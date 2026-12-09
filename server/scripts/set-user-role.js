import pool from "../src/configs/postgres.js";
import { closeRedisConnection } from "../src/configs/redis.js";
import { UserRoleService } from "../src/services/user-role.service.js";

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const eqIndex = token.indexOf("=");
    if (eqIndex !== -1) {
      args[token.slice(2, eqIndex)] = token.slice(eqIndex + 1);
    } else {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        args[key] = next;
        i += 1;
      } else {
        args[key] = "true";
      }
    }
  }
  return args;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const email = args.email || null;
  const userId = args["user-id"] || args.userId || null;
  const role = args.role || null;
  const actor = args.actor || process.env.USER || "cli-operator";
  const reason = args.reason || null;

  if ((!email && !userId) || !role) {
    console.error(
      "Usage: npm run role:set -- --email <user@example.com> --role <admin|customer> [--actor <operator>] [--reason \"...\"]"
    );
    process.exitCode = 1;
    return;
  }

  try {
    const summary = await UserRoleService.setUserRole({
      email,
      userId,
      role,
      actor,
      reason,
    });
    console.log(JSON.stringify({ ok: true, result: summary }, null, 2));
  } catch (err) {
    console.error(
      JSON.stringify(
        {
          ok: false,
          code: err?.code || "ROLE_UPDATE_FAILED",
          message: err?.message || "Failed to update user role",
        },
        null,
        2
      )
    );
    process.exitCode = 1;
  } finally {
    await closeRedisConnection().catch(() => {});
    await pool.end().catch(() => {});
  }
}

main();
