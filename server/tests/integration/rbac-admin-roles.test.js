import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import bcrypt from "bcrypt";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import app from "../../src/app.js";
import pool from "../../src/configs/postgres.js";
import { redisClient } from "../../src/configs/redis.js";
import { UserRoleService } from "../../src/services/user-role.service.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";
import { closeReservationExpiryQueue } from "../../src/queues/reservation-expiry.queue.js";
import { closeDomainEventsQueue } from "../../src/queues/domain-events.queue.js";

const execFileAsync = promisify(execFile);

function extractRefreshCookie(res) {
  const setCookie = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const raw of setCookie) {
    if (raw.startsWith("refreshToken=")) {
      return raw.split(";")[0];
    }
  }
  return "";
}

test("Step 64 — Database-Backed Admin RBAC & Privilege Escalation Controls", async (t) => {
  let server;
  let baseUrl;
  const createdUserIds = [];
  const password = "FlashCart!Step64Pass";

  t.before(async () => {
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    baseUrl = `http://localhost:${server.address().port}`;
  });

  t.after(async () => {
    if (createdUserIds.length > 0) {
      for (const uid of createdUserIds) {
        await redisClient.del(`auth:user:${uid}`, `auth:user-sessions:${uid}`).catch(() => {});
      }
      await pool.query(
        `DELETE FROM auth.refresh_tokens
         WHERE session_id IN (SELECT id FROM auth.sessions WHERE user_id = ANY($1::uuid[]))`,
        [createdUserIds]
      );
      await pool.query(`DELETE FROM auth.sessions WHERE user_id = ANY($1::uuid[])`, [createdUserIds]);
      await pool.query(`DELETE FROM users.role_audit_logs WHERE target_user_id = ANY($1::uuid[])`, [
        createdUserIds,
      ]);
      await pool.query(`DELETE FROM users.users WHERE id = ANY($1::uuid[])`, [createdUserIds]);
    }

    await new Promise((resolve) => server.close(resolve));
    await closeReservationExpiryQueue();
    await closeDomainEventsQueue();
    await closeEmailQueue();
    await redisClient.quit();
    await pool.end();
  });

  async function seedActiveCustomer(email, fullName = "RBAC Test User") {
    const hash = await bcrypt.hash(password, 10);
    const res = await pool.query(
      `INSERT INTO users.users (full_name, email, password_hash, account_status, email_verified_at)
       VALUES ($1, $2, $3, 'active', CURRENT_TIMESTAMP)
       RETURNING id, email, role`,
      [fullName, email, hash]
    );
    createdUserIds.push(res.rows[0].id);
    return res.rows[0];
  }

  await t.test("1. Ordinary customer cannot access admin routes", async () => {
    const email = `rbac_cust_${Date.now()}@example.com`;
    await seedActiveCustomer(email, "Ordinary Shopper");

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    assert.strictEqual(loginRes.status, 200);
    const loginBody = await loginRes.json();
    assert.strictEqual(loginBody.user.role, "customer");
    assert.strictEqual(loginBody.user.is_admin, false);

    const adminRes = await fetch(`${baseUrl}/api/v1/admin/overview`, {
      headers: { Authorization: `Bearer ${loginBody.accessToken}` },
    });
    assert.strictEqual(adminRes.status, 403);
  });

  await t.test("2. Registering with an @admin.flashcart.com domain does NOT grant admin privileges", async () => {
    const email = `spoof_${Date.now()}@admin.flashcart.com`;
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        full_name: "Domain Spoofer",
        email,
        password,
      }),
    });
    assert.ok([201, 202].includes(regRes.status));
    const regBody = await regRes.json();
    if (regBody.user) {
      assert.strictEqual(regBody.user.role, "customer");
      assert.strictEqual(regBody.user.is_admin, false);
    }

    const dbRes = await pool.query(
      `SELECT id, role FROM users.users WHERE LOWER(email) = LOWER($1)`,
      [email]
    );
    assert.strictEqual(dbRes.rowCount, 1);
    const uid = dbRes.rows[0].id;
    createdUserIds.push(uid);
    assert.strictEqual(dbRes.rows[0].role, "customer");

    // Verify account, log in, and confirm admin endpoints reject 403
    await pool.query(
      `UPDATE users.users SET account_status = 'active', email_verified_at = CURRENT_TIMESTAMP WHERE id = $1`,
      [uid]
    );
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const loginBody = await loginRes.json();
    assert.strictEqual(loginRes.status, 200);
    assert.strictEqual(loginBody.user.role, "customer");
    assert.strictEqual(loginBody.user.is_admin, false);

    const adminRes = await fetch(`${baseUrl}/api/v1/admin/overview`, {
      headers: { Authorization: `Bearer ${loginBody.accessToken}` },
    });
    assert.strictEqual(adminRes.status, 403);
  });

  await t.test("3. Supplying role=admin or is_admin=true in registration is rejected", async () => {
    const suffix = Date.now();
    const resRole = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        full_name: "Self Promoter",
        email: `self_role_${suffix}@example.com`,
        password,
        role: "admin",
      }),
    });
    assert.strictEqual(resRole.status, 400);

    const resFlag = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        full_name: "Self Promoter Flag",
        email: `self_flag_${suffix}@example.com`,
        password,
        is_admin: true,
      }),
    });
    assert.strictEqual(resFlag.status, 400);
  });

  await t.test("4-7. Promote admin via CLI/service, demote, defeat stale Redis role cache, and block refresh escalation", async () => {
    const email = `ops_lifecycle_${Date.now()}@flashcart-users.example.com`;
    const seeded = await seedActiveCustomer(email, "Promoted Operator");

    // Promote via operator CLI script (proving CLI works end-to-end without hardcoded emails)
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "scripts/set-user-role.js",
        "--email",
        email,
        "--role",
        "admin",
        "--actor",
        "step64-audit",
        "--reason",
        "Initial provisioning test",
      ],
      { cwd: process.cwd() }
    );
    const jsonStart = stdout.indexOf("{");
    const jsonEnd = stdout.lastIndexOf("}");
    assert.ok(jsonStart !== -1 && jsonEnd >= jsonStart, `Unexpected CLI stdout: ${stdout}`);
    const cliResult = JSON.parse(stdout.slice(jsonStart, jsonEnd + 1));
    assert.strictEqual(cliResult.ok, true);
    assert.strictEqual(cliResult.result.role, "admin");
    assert.strictEqual(cliResult.result.previous_role, "customer");

    // Login as promoted admin (note non-@admin.flashcart.com domain!)
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    assert.strictEqual(loginRes.status, 200);
    const cookie = extractRefreshCookie(loginRes);
    const loginBody = await loginRes.json();
    const adminToken = loginBody.accessToken;
    assert.strictEqual(loginBody.user.role, "admin");
    assert.strictEqual(loginBody.user.is_admin, true);

    // Promoted admin succeeds on admin routes
    const allowedRes = await fetch(`${baseUrl}/api/v1/admin/overview`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.strictEqual(allowedRes.status, 200);

    // Audit log recorded promotion
    const promoAudit = await pool.query(
      `SELECT previous_role, new_role, actor FROM users.role_audit_logs WHERE target_user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [seeded.id]
    );
    assert.strictEqual(promoAudit.rowCount, 1);
    assert.strictEqual(promoAudit.rows[0].new_role, "admin");

    // Demote back to customer
    const demoted = await UserRoleService.setUserRole({
      email,
      role: "customer",
      actor: "security-reviewer",
      reason: "Revoke privileges",
    });
    assert.strictEqual(demoted.role, "customer");
    assert.strictEqual(demoted.changed, true);
    assert.strictEqual(await redisClient.get(`auth:user:${seeded.id}`), null);

    // Warm Redis session cache as customer, then inject stale/poisoned Redis admin role
    const preCheckMe = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.strictEqual(preCheckMe.status, 200);
    assert.strictEqual((await preCheckMe.json()).user.role, "customer");

    await redisClient.set(
      `auth:user:${seeded.id}`,
      JSON.stringify({ account_status: "active", role: "admin" }),
      "EX",
      60
    );

    // 5 & 6: Demoted admin loses access EVEN when Redis auth:session & auth:user both claim 'admin'
    const revokedRes = await fetch(`${baseUrl}/api/v1/admin/overview`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.strictEqual(revokedRes.status, 403);

    // Stale Redis user cache was healed immediately on drift detection
    const healedCache = await redisClient.get(`auth:user:${seeded.id}`);
    assert.strictEqual(healedCache, null);

    // 7: Refreshing session returns customer role cleanly and refreshed token cannot access admin
    const refreshRes = await fetch(`${baseUrl}/api/auth/refresh-token`, {
      method: "POST",
      headers: { Cookie: cookie },
    });
    assert.strictEqual(refreshRes.status, 200);
    const refreshBody = await refreshRes.json();
    assert.strictEqual(refreshBody.user.role, "customer");
    assert.strictEqual(refreshBody.user.is_admin, false);

    const refreshedAdminRes = await fetch(`${baseUrl}/api/v1/admin/overview`, {
      headers: { Authorization: `Bearer ${refreshBody.accessToken}` },
    });
    assert.strictEqual(refreshedAdminRes.status, 403);

    // 8: Normal customer routes (/api/auth/me, /api/v1/orders) still work for the demoted customer
    const meRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${refreshBody.accessToken}` },
    });
    assert.strictEqual(meRes.status, 200);
    const meBody = await meRes.json();
    assert.strictEqual(meBody.user.role, "customer");
    assert.strictEqual(meBody.user.is_admin, false);

    const ordersRes = await fetch(`${baseUrl}/api/v1/orders`, {
      headers: { Authorization: `Bearer ${refreshBody.accessToken}` },
    });
    assert.strictEqual(ordersRes.status, 200);
  });
});
