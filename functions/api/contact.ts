// Cloudflare Pages Function: POST /api/contact. Only the wiring lives here; the logic and its
// tests are in contact/.
import { connect } from "cloudflare:sockets";
import { handleContact, type ContactEnv } from "../../contact/src/handler.js";
import { sendSmtp } from "../../contact/src/smtp.js";

export const onRequestPost = (context: { request: Request; env: ContactEnv }) =>
  handleContact(context.request, context.env, (config, mail) =>
    sendSmtp(config, mail, (hostname, port) => connect({ hostname, port }, { secureTransport: "on" }))
  );
