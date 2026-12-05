
import nodemailer from "nodemailer";
import config from "../configs/env.js";

// ==========================================
// 1. CREATE SMTP TRANSPORTER
// ==========================================

const transporter = nodemailer.createTransport({
    host: config.SMTP_HOST,

    port: Number(config.SMTP_PORT),

    // Port 465 uses implicit TLS.
    // Port 587 normally starts with STARTTLS.
    secure: Number(config.SMTP_PORT) === 465,

    auth: {
        user: config.SMTP_USER,
        pass: config.SMTP_PASSWORD
    },

    // Connection pooling improves efficiency
    // when sending multiple emails.
    pool: true,
    maxConnections: 5,
    maxMessages: 100,

    tls: {
        minVersion: "TLSv1.2"
    }
});

// ==========================================
// 2. ESCAPE HTML INPUT
// ==========================================

const escapeHtml = (value = "") => {
    return String(value).replace(/[&<>"']/g, (char) => {
        const entities = {
            "&": "&amp;",
            "<": "&lt;",
            ">": "&gt;",
            '"': "&quot;",
            "'": "&#39;"
        };

        return entities[char];
    });
};

// ==========================================
// 3. SEND VERIFICATION EMAIL
// ==========================================

const sendVerificationEmail = async ({
    to,
    fullName,
    otp
}) => {

    if (!to || !otp || !/^\d{6}$/.test(otp)) {
        throw new Error("Invalid verification email details");
    }

    const safeName = escapeHtml(fullName || "User");

    const mailOptions = {
        from: config.MAIL_FROM,

        to,

        subject: "Verify your email address",

        // Plain-text fallback
        text: `
Hello ${fullName || "User"},

Thank you for registering.

Your email verification code is: ${otp}

This code expires 10 minutes after it was generated.

Do not share this code with anyone.

If you did not request this verification, you can ignore this email.
        `.trim(),

        // HTML email
        html: `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1.0" />
            <title>Email Verification</title>
        </head>

        <body style="
            margin: 0;
            padding: 30px 15px;
            background-color: #f4f6f8;
            font-family: Arial, sans-serif;
        ">

            <div style="
                max-width: 480px;
                margin: auto;
                background: #ffffff;
                padding: 30px;
                border-radius: 10px;
            ">

                <h2 style="color: #222;">
                    Verify your email
                </h2>

                <p style="color: #555;">
                    Hello ${safeName},
                </p>

                <p style="color: #555;">
                    Thank you for registering.
                    Please use the following code to activate your account.
                </p>

                <div style="
                    margin: 25px 0;
                    padding: 18px;
                    background: #f1f5f9;
                    text-align: center;
                    border-radius: 8px;
                ">

                    <span style="
                        font-size: 32px;
                        font-weight: bold;
                        letter-spacing: 8px;
                        color: #2563eb;
                    ">
                        ${otp}
                    </span>

                </div>

                <p style="color: #555;">
                    This code expires 10 minutes after it was generated.
                </p>

                <p style="color: #d97706;">
                    Never share this verification code with anyone.
                </p>

                <hr style="
                    border: none;
                    border-top: 1px solid #eee;
                    margin: 25px 0;
                " />

                <p style="
                    color: #888;
                    font-size: 12px;
                ">
                    If you did not request this verification,
                    you can safely ignore this email.
                </p>

            </div>

        </body>
        </html>
        `
    };

    // Send email.
    const info = await transporter.sendMail(mailOptions);

    // Treat rejected recipients as a delivery failure.
    if (info.rejected && info.rejected.length > 0) {
        throw new Error("Email recipient was rejected by the SMTP server");
    }

    return {
        messageId: info.messageId,
        accepted: info.accepted
    };
};

// ==========================================
// 3A-2. SEND PASSWORD RESET OTP EMAIL
// ==========================================

const sendPasswordResetEmail = async ({
    to,
    fullName,
    otp
}) => {
    if (!to || !otp || !/^\d{6}$/.test(otp)) {
        throw new Error("Invalid password reset email details");
    }

    const safeName = escapeHtml(fullName || "User");

    const mailOptions = {
        from: config.MAIL_FROM,
        to,
        subject: "Reset your FlashCart password",
        text: `
Hello ${fullName || "User"},

Use the following one-time verification code to reset your FlashCart password:

Verification Code: ${otp}

This code expires 10 minutes after it was generated and can only be used once.

If you did not request a password reset, you can safely ignore this email — your password has not changed.
        `.trim(),
        html: `
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="UTF-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1.0" />
            <title>Password Reset Code</title>
        </head>
        <body style="margin:0;padding:30px 15px;background-color:#f4f6f8;font-family:Arial,sans-serif;">
            <div style="max-width:480px;margin:auto;background:#ffffff;padding:30px;border-radius:10px;">
                <h2 style="color:#171717;">Reset your password</h2>
                <p style="color:#525252;">Hello ${safeName},</p>
                <p style="color:#525252;">
                    Enter the verification code below to confirm your password reset request.
                </p>
                <div style="margin:25px 0;padding:18px;background:#f8f8f7;text-align:center;border-radius:8px;border:1px solid #e5e5e3;">
                    <span style="font-size:32px;font-weight:bold;letter-spacing:8px;color:#c2410c;">
                        ${otp}
                    </span>
                </div>
                <p style="color:#525252;">
                    This code expires 10 minutes after it was generated and can only be used once.
                </p>
                <hr style="border:none;border-top:1px solid #e5e5e3;margin:25px 0;" />
                <p style="color:#737373;font-size:12px;">
                    If you did not request a password reset, you can safely ignore this email.
                </p>
            </div>
        </body>
        </html>
        `
    };

    const info = await transporter.sendMail(mailOptions);
    if (info.rejected && info.rejected.length > 0) {
        throw new Error("Email recipient was rejected by the SMTP server");
    }

    return {
        messageId: info.messageId,
        accepted: info.accepted
    };
};

// ==========================================
// 3B. ORDER LIFECYCLE TRANSACTIONAL EMAILS
// ==========================================

export const buildOrderLifecycleEmailContent = ({
    eventType,
    fullName,
    order,
    items = [],
    payload = {}
}) => {
    const recipientName = fullName || "Customer";
    const safeName = escapeHtml(recipientName);
    const shortOrderId = String(order.id).slice(0, 8).toUpperCase();
    const currency = order.currency || payload.currency || "INR";
    const totalAmount = order.total_amount ?? payload.totalAmount ?? payload.amount ?? "0.00";

    const itemsText = items.length > 0
        ? items
            .map((item) => `- ${item.product_name} (${item.product_sku}) x${item.quantity}: ${item.total_price} ${currency}`)
            .join("\n")
        : `- Flash Sale Order #${shortOrderId}: ${totalAmount} ${currency}`;

    const itemsHtml = items.length > 0
        ? items
            .map(
                (item) => `
                <tr>
                    <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;">${escapeHtml(item.product_name)} <span style="color:#6b7280;">(${escapeHtml(item.product_sku)})</span></td>
                    <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;text-align:center;">${Number(item.quantity)}</td>
                    <td style="padding:8px 0;border-bottom:1px solid #e5e7eb;text-align:right;">${escapeHtml(item.total_price)} ${escapeHtml(currency)}</td>
                </tr>`
            )
            .join("")
        : `<tr><td colspan="3" style="padding:8px 0;">Order #${escapeHtml(shortOrderId)} — ${escapeHtml(totalAmount)} ${escapeHtml(currency)}</td></tr>`;

    if (eventType === "order.paid") {
        const subject = `FlashCart Order Confirmed — #${shortOrderId}`;
        const text = `
Hello ${recipientName},

Your FlashCart order #${order.id} is confirmed!

Items:
${itemsText}

Total Paid: ${totalAmount} ${currency}
Thank you for shopping with FlashCart.
        `.trim();

        const html = `<!DOCTYPE html>
<html>
<body style="font-family:Arial,sans-serif;color:#111827;line-height:1.5;">
    <h2>Order Confirmed — #${escapeHtml(shortOrderId)}</h2>
    <p>Hello ${safeName},</p>
    <p>Thank you for your purchase! Your payment has been settled and your flash-sale order is confirmed.</p>
    <table style="width:100%;max-width:560px;border-collapse:collapse;margin:16px 0;">
        <thead>
            <tr>
                <th style="text-align:left;border-bottom:2px solid #111827;padding-bottom:6px;">Item</th>
                <th style="text-align:center;border-bottom:2px solid #111827;padding-bottom:6px;">Qty</th>
                <th style="text-align:right;border-bottom:2px solid #111827;padding-bottom:6px;">Total</th>
            </tr>
        </thead>
        <tbody>${itemsHtml}</tbody>
    </table>
    <p><strong>Total Paid: ${escapeHtml(totalAmount)} ${escapeHtml(currency)}</strong></p>
</body>
</html>`;

        return { subject, text, html };
    }

    if (eventType === "order.cancelled") {
        const subject = `FlashCart Order Cancelled — #${shortOrderId}`;
        const text = `
Hello ${recipientName},

Your FlashCart order #${order.id} has been cancelled and your inventory reservation has been released.
No payment has been captured for this order.
        `.trim();

        const html = `<!DOCTYPE html>
<html>
<body style="font-family:Arial,sans-serif;color:#111827;line-height:1.5;">
    <h2>Order Cancelled — #${escapeHtml(shortOrderId)}</h2>
    <p>Hello ${safeName},</p>
    <p>Your order <code>${escapeHtml(order.id)}</code> has been cancelled and the reserved inventory has been released.</p>
</body>
</html>`;

        return { subject, text, html };
    }

    if (eventType === "payment.refunded") {
        const refundId = payload.refundId || "N/A";
        const refundAmount = payload.amount ?? totalAmount;
        const reason = payload.reason || "inventory_expired";

        const subject = `FlashCart Refund Initiated — #${shortOrderId}`;
        const text = `
Hello ${recipientName},

We initiated a refund for order #${order.id} because your flash-sale reservation expired or was cancelled before payment completed (${reason}).

Refund ID: ${refundId}
Refund Amount: ${refundAmount} ${currency}
        `.trim();

        const html = `<!DOCTYPE html>
<html>
<body style="font-family:Arial,sans-serif;color:#111827;line-height:1.5;">
    <h2>Refund Initiated — #${escapeHtml(shortOrderId)}</h2>
    <p>Hello ${safeName},</p>
    <p>Your payment arrived after the reservation window ended (${escapeHtml(reason)}), so we have automatically initiated a full refund.</p>
    <p><strong>Refund ID:</strong> ${escapeHtml(refundId)}<br/><strong>Amount:</strong> ${escapeHtml(refundAmount)} ${escapeHtml(currency)}</p>
</body>
</html>`;

        return { subject, text, html };
    }

    throw new Error(`Unsupported order lifecycle email eventType: ${eventType}`);
};

const sendOrderLifecycleEmail = async ({
    eventType,
    to,
    fullName,
    order,
    items = [],
    payload = {}
}) => {
    if (!to || !order?.id || !eventType) {
        throw new Error("Recipient email, order, and eventType are required");
    }

    const { subject, text, html } = buildOrderLifecycleEmailContent({
        eventType,
        fullName,
        order,
        items,
        payload
    });

    const info = await transporter.sendMail({
        from: config.MAIL_FROM,
        to,
        subject,
        text,
        html
    });

    if (info.rejected && info.rejected.length > 0) {
        throw new Error("Email recipient was rejected by the SMTP server");
    }

    return {
        messageId: info.messageId,
        accepted: info.accepted,
        subject
    };
};

// ==========================================
// 4. VERIFY SMTP CONNECTION
// ==========================================

const verifyMailerConnection = async () => {
    await transporter.verify();

    console.log("SMTP connection is ready");
};

// ==========================================
// 5. EXPORT MAILER SERVICE
// ==========================================

export default {
    sendVerificationEmail,
    sendPasswordResetEmail,
    sendOrderLifecycleEmail,
    buildOrderLifecycleEmailContent,
    verifyMailerConnection
};
