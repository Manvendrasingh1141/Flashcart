import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import app from "../../src/app.js";
import redis from "../../src/configs/redis.js";
import pool from "../../src/configs/postgres.js";
import { closeEmailQueue } from "../../src/queues/email.queue.js";

describe("Multi-Tier Identity Rate Limiting (Integration Tests)", () => {
    let server;
    let baseUrl;
    const testEmail = `target-victim-${Date.now()}@example.com`;

    before(async () => {
        server = http.createServer(app);
        await new Promise((r) => server.listen(0, r));
        baseUrl = `http://localhost:${server.address().port}`;
    });

    after(async () => {
        // Clear all ratelimit test keys
        const keys = await redis.keys("flashcart:ratelimit:*");
        if (keys.length > 0) {
            await redis.del(...keys);
        }
        await new Promise((r) => server.close(r));
        await closeEmailQueue();
        await redis.quit();
        await pool.end();
    });

    it("should allow login attempts within capacity and then throttle targeting the same email", async () => {
        const loginPayload = {
            email: testEmail,
            password: "WrongPassword123!"
        };

        const postLogin = async () => {
            const res = await fetch(`${baseUrl}/api/auth/login`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(loginPayload)
            });
            const body = await res.json();
            return { status: res.status, body, headers: res.headers };
        };

        // Attempts 1 to 5 should pass rate limiting (even if credentials fail -> 400/401)
        for (let i = 1; i <= 5; i++) {
            const res = await postLogin();
            assert.notEqual(res.status, 429, `Attempt ${i} should not be rate limited`);
            assert.ok(res.headers.get("x-ratelimit-remaining") !== null);
        }

        // 6th attempt targeting the SAME email must be blocked with HTTP 429!
        const blockedRes = await postLogin();
        assert.equal(blockedRes.status, 429, "6th attempt for this email must be rate-limited");
        assert.equal(blockedRes.body.error.code, "RATE_LIMIT_EXCEEDED");
        assert.ok(Number(blockedRes.headers.get("retry-after")) >= 1);
    });

    it("should rate-limit OTP resends strictly (max 3 sends per email)", async () => {
        const otpEmail = `otp-target-${Date.now()}@example.com`;
        const resendPayload = { email: otpEmail };

        const postResend = async () => {
            const res = await fetch(`${baseUrl}/api/auth/resend-otp`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(resendPayload)
            });
            const body = await res.json();
            return { status: res.status, body };
        };

        // Send 1, 2, 3
        const r1 = await postResend();
        assert.notEqual(r1.status, 429);
        const r2 = await postResend();
        assert.notEqual(r2.status, 429);
        const r3 = await postResend();
        assert.notEqual(r3.status, 429);

        // Send 4 -> throttled with 429!
        const r4 = await postResend();
        assert.equal(r4.status, 429);
        assert.equal(r4.body.error.code, "RATE_LIMIT_EXCEEDED");
    });
});
