import { vi } from "vitest";
import { ConnectorError, mailTransport, type MailTransport } from "@olorinm/agent-connectors";

export const code = "mock".repeat(4);
export const mailbox = (user: string, domain: string) => [user + ".mau.fixture", domain].join("@");
export const box = (email: string) => ({ email, password: code, provider: email.endsWith("@gmail.com") ? "gmail" as const : "netease" as const });
export const addresses = [mailbox("one", "gmail.com"), mailbox("two", "gmail.com"), mailbox("three", "163.com"), mailbox("four", "126.com")];
export const outbound = { to: "recipient@example.test", subject: "Meeting", text: "Can we talk?" };
export function transport(): MailTransport {
  return {
    ...mailTransport,
    verify: vi.fn(async ({ password }) => { if (password !== code) throw new ConnectorError("mail_auth_failed"); }),
    download: async () => ({ bytes: Buffer.alloc(6 * 1024 * 1024, 49), name:"report.pdf", mediaType:"application/pdf" }),
    read: vi.fn(async ({ email }) => ({ text: "Body from " + email })),
    search: vi.fn(async ({ email }) => ({ email, messages: [{ id: "123:4" }] })),
    send: vi.fn(async ({ email }) => ({ sentFrom: email })),
  };
}
