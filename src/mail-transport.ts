import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { createTransport } from "nodemailer";
import { ConnectorError, type Json } from "@olorinm/agent-connectors";
import { z } from "zod";

const domains = { "gmail.com": "gmail.com", "googlemail.com": "gmail.com",
  "163.com": "163.com", "126.com": "126.com", "yeah.net": "yeah.net" } as const;
export const mailboxInput = z.strictObject({ provider: z.enum(["gmail", "netease"]), email: z.email().max(200),
  password: z.string().min(1).max(128) });
export type Mailbox = z.infer<typeof mailboxInput>;

/** Never accept a server, port, redirect or sender override from a browser or a tool. */
export function mailDomain(box: Mailbox) {
  const domain = box.email.split("@")[1] as keyof typeof domains;
  if (!Object.hasOwn(domains, domain) || (domains[domain] === "gmail.com") !== (box.provider === "gmail"))
    throw new ConnectorError("mail_domain_invalid");
  return domains[domain];
}
export function normalizeMailbox(input: Mailbox): Mailbox {
  const box = { ...input, email: input.email.toLowerCase(), password: input.password.trim() };
  mailDomain(box);
  if (box.provider === "gmail") box.password = box.password.replaceAll(" ", "");
  if (!/^[a-zA-Z0-9]{16}$/.test(box.password)) throw new ConnectorError("mail_code_invalid");
  return box;
}

const oneLine = z.string().min(1).max(256).regex(/^[^\r\n\0]+$/);
export const searchInput = z.strictObject({ from: oneLine.optional(), subject: oneLine.optional(), text: oneLine.optional(),
  unread: z.boolean().optional(), limit: z.number().int().min(1).max(50).optional() });
export const readInput = z.strictObject({ id: z.string().regex(/^[1-9]\d{0,15}:[1-9]\d{0,9}$/) });
export const sendInput = z.strictObject({ to: z.email().max(254), subject: oneLine, text: z.string().min(1).max(24_000),
  inReplyTo: oneLine.optional() });
export interface MailTransport {
  verify(box: Mailbox, signal: AbortSignal): Promise<void>;
  search(box: Mailbox, input: z.infer<typeof searchInput>, signal: AbortSignal): Promise<Json>;
  read(box: Mailbox, input: z.infer<typeof readInput>, signal: AbortSignal): Promise<Json>;
  send(box: Mailbox, input: z.infer<typeof sendInput>, signal: AbortSignal): Promise<Json>;
}

const maxMessage = 5 * 1024 * 1024;
const options = (box: Mailbox) => ({
  secure: true, auth: { user: box.email, pass: box.password }, tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" as const },
  connectionTimeout: 12_000, greetingTimeout: 12_000, socketTimeout: 25_000, logger: false as const,
});
function smtp(box: Mailbox) {
  return createTransport({ ...options(box), host: "smtp." + mailDomain(box), port: 465,
    disableFileAccess: true, disableUrlAccess: true, debug: false });
}
function failure(error: unknown, protocol: "imap" | "smtp") {
  if (error instanceof ConnectorError) return error;
  const e = error as { authenticationFailed?: boolean; code?: string; responseCode?: number } | undefined;
  return new ConnectorError(e?.authenticationFailed || e?.code === "EAUTH" || e?.responseCode === 535
    ? "mail_auth_failed" : "mail_" + protocol + "_unavailable");
}
async function inbox<T>(box: Mailbox, signal: AbortSignal, work: (client: ImapFlow, validity: string) => Promise<T>) {
  const client = new ImapFlow({ ...options(box), host: "imap." + mailDomain(box), port: 993,
    clientInfo: { name: "Mau", version: "1.0", vendor: "Mau" }, disableAutoIdle: true, maxLiteralSize: maxMessage + 1024 });
  const close = () => client.close();
  client.on("error", close);
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    await client.connect();
    // EXAMINE + BODY.PEEK leave unread messages untouched.
    const folder = await client.mailboxOpen("INBOX", { readOnly: true });
    return await work(client, String(folder.uidValidity));
  } catch (error) { throw failure(error, "imap"); }
  finally {
    signal.removeEventListener("abort", close);
    close();
  }
}
export const mailTransport: MailTransport = {
  async verify(box, signal) {
    await inbox(box, signal, async () => {});
    const sender = smtp(box);
    try { signal.throwIfAborted(); await sender.verify(); }
    catch (error) { throw failure(error, "smtp"); }
    finally { sender.close(); }
  },
  search(box, { from, subject, text, unread, limit = 15 }, signal) {
    return inbox<Json>(box, signal, async (client, validity) => {
      const hits = await client.search({ ...(!from && !subject && !text && !unread ? { all: true } : {}),
        ...(from ? { from } : {}), ...(subject ? { subject } : {}), ...(text ? { text } : {}),
        ...(unread ? { seen: false } : {}) }, { uid: true });
      if (!hits) throw new ConnectorError("mail_search_failed");
      if (!hits.length) return { messages: [], total: 0 };
      const recent = hits.sort((a, b) => b - a).slice(0, limit);
      const messages = await client.fetchAll(recent, { envelope: true, flags: true }, { uid: true });
      return { total: hits.length, messages: messages.sort((a, b) => b.uid - a.uid).map(m => ({
        id: validity + ":" + m.uid, subject: (m.envelope?.subject ?? "").slice(0, 500),
        from: (m.envelope?.from?.[0]?.address ?? "").slice(0, 254), date: m.envelope?.date instanceof Date ? m.envelope.date.toISOString() : m.envelope?.date ?? "",
        unread: !m.flags?.has("\\Seen"),
      })) };
    });
  },
  read(box, { id }, signal) {
    return inbox<Json>(box, signal, async (client, validity) => {
      const [epoch, uid] = id.split(":");
      if (epoch !== validity) throw new ConnectorError("mail_message_stale");
      const message = await client.fetchOne(uid!, { size: true, source: { start: 0, maxLength: maxMessage + 1 } }, { uid: true });
      if (!message || !message.source || message.uid !== Number(uid)) throw new ConnectorError("mail_message_not_found");
      if ((message.size ?? 0) > maxMessage || message.source.length > maxMessage) throw new ConnectorError("mail_message_too_large");
      const mail = await simpleParser(message.source, { skipTextToHtml: true, keepCidLinks: true, maxHtmlLengthToParse: 1_000_000 });
      const text = mail.text ?? "";
      const replyTo = mail.replyTo?.value[0]?.address ?? mail.from?.value[0]?.address;
      return { id, ...(replyTo && { replyTo }), ...(mail.messageId && { messageId: mail.messageId }), from: mail.from?.text.slice(0, 500) ?? "", subject: mail.subject?.slice(0, 500) ?? "",
        date: mail.date?.toISOString() ?? "", text: text.slice(0, 32_000), truncated: text.length > 32_000,
        attachments: mail.attachments.slice(0, 50).map(a => ({ filename: a.filename?.slice(0, 256) ?? "", size: a.size })) };
    });
  },
  async send(box, input, signal) {
    const sender = smtp(box);
    try {
      signal.throwIfAborted();
      const receipt = await sender.sendMail({ from: box.email, to: input.to, subject: input.subject, text: input.text, ...(input.inReplyTo && { inReplyTo: input.inReplyTo, references: [input.inReplyTo] }),
        envelope: { from: box.email, to: [input.to] } });
      return { messageId: receipt.messageId, accepted: receipt.accepted.length };
    } catch (error) {
      const reason = failure(error, "smtp");
      if (reason.code === "mail_auth_failed") throw reason;
      // A lost SMTP response may follow delivery. Do not classify it as safe to retry.
      throw new Error("mail_send_uncertain");
    } finally { sender.close(); }
  },
};
