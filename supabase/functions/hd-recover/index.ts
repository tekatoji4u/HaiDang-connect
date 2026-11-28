// Supabase Edge Function: hd-recover — quên mật khẩu
//  info      {username}                         → câu hỏi bảo mật, có email hay không
//  verify    {username, verifier}               → trả khoá riêng (đã mã hoá bằng câu trả lời) nếu đúng
//  send_otp  {username}                         → gửi mã 6 số tới email khôi phục (cần RESEND)
//  reset     {username, method, verifier|otp, password, backup, public_key?}
// Sai 5 lần → khoá 15 phút.
import { admin, checkHash, cors, isB64, isHex64, isUser, json, slowHash } from "./util.ts";

type Row = { user_id: string; username: string; question: string | null; answer_hash: string | null; rec_enc: string | null;
  rec_salt: string | null; rec_iv: string | null; email: string | null; otp_hash: string | null; otp_expires: string | null;
  otp_sent_at: string | null; failed: number; locked_until: string | null };

const mask = (e: string) => { const [a, d] = e.split("@"); return a.slice(0, 2) + "•••@" + d; };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  try {
    const body = await req.json();
    const u = String(body.username ?? "").toLowerCase();
    if (!isUser(u)) return json({ error: "Tên người dùng không hợp lệ" }, 400);
    const db = admin();
    const { data: r } = await db.from("hd_recovery").select("*").eq("username", u).maybeSingle<Row>();

    if (body.action === "info") {
      return json({ question: r?.question ?? null, has_email: !!r?.email, email_hint: r?.email ? mask(r.email) : null });
    }
    if (!r) return json({ error: "Tài khoản chưa thiết lập khôi phục mật khẩu" }, 404);
    if (r.locked_until && new Date(r.locked_until) > new Date()) {
      const m = Math.ceil((new Date(r.locked_until).getTime() - Date.now()) / 60000);
      return json({ error: `Bạn nhập sai quá nhiều lần. Thử lại sau ${m} phút.` }, 429);
    }
    const fail = async () => {
      const f = r.failed + 1;
      await db.from("hd_recovery").update(f >= 5 ? { failed: 0, locked_until: new Date(Date.now() + 15 * 60000).toISOString() } : { failed: f }).eq("user_id", r.user_id);
      return json({ error: f >= 5 ? "Sai quá 5 lần. Tài khoản tạm khoá khôi phục 15 phút." : `Không đúng. Còn ${5 - f} lần thử.` }, 401);
    };
    const answerOk = async () => isHex64(body.verifier) && (await checkHash(body.verifier, r.answer_hash));
    const otpOk = async () => typeof body.otp === "string" && /^\d{6}$/.test(body.otp) && !!r.otp_expires &&
      new Date(r.otp_expires) > new Date() && (await checkHash(body.otp + "|" + u, r.otp_hash));

    if (body.action === "verify") {
      if (!r.answer_hash) return json({ error: "Tài khoản không có câu hỏi bảo mật" }, 400);
      if (!(await answerOk())) return fail();
      return json({ rec_enc: r.rec_enc, rec_salt: r.rec_salt, rec_iv: r.rec_iv });
    }

    if (body.action === "send_otp") {
      if (!r.email) return json({ error: "Tài khoản không có email khôi phục" }, 400);
      if (r.otp_sent_at && Date.now() - new Date(r.otp_sent_at).getTime() < 60000) return json({ error: "Vui lòng đợi 1 phút trước khi gửi lại mã" }, 429);
      const { data: cfg } = await db.from("hd_config").select("key,value").in("key", ["resend_api_key", "mail_from"]);
      const c = Object.fromEntries((cfg ?? []).map((x: { key: string; value: string }) => [x.key, x.value]));
      if (!c.resend_api_key) return json({ error: "Chức năng gửi email chưa được kích hoạt. Hãy dùng câu hỏi bảo mật." }, 503);
      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
      await db.from("hd_recovery").update({ otp_hash: await slowHash(code + "|" + u), otp_expires: new Date(Date.now() + 10 * 60000).toISOString(), otp_sent_at: new Date().toISOString() }).eq("user_id", r.user_id);
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST", headers: { Authorization: `Bearer ${c.resend_api_key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ from: c.mail_from || "Hải Đăng <onboarding@resend.dev>", to: [r.email], subject: `Mã khôi phục Hải Đăng: ${code}`,
          html: `<div style="font-family:sans-serif;max-width:420px"><h2>Hải Đăng</h2><p>Mã khôi phục mật khẩu cho <b>@${u}</b>:</p><p style="font-size:32px;letter-spacing:8px;font-weight:700">${code}</p><p>Mã có hiệu lực 10 phút. Nếu bạn không yêu cầu, hãy bỏ qua email này.</p><p style="color:#888;font-size:12px">Powered by Hải Đăng</p></div>` }),
      });
      if (!res.ok) return json({ error: "Không gửi được email. Thử lại sau." }, 502);
      return json({ sent: true, email_hint: mask(r.email) });
    }

    if (body.action === "reset") {
      const { password, backup, public_key, method } = body;
      if (!isHex64(password) || !backup || !isB64(backup.enc_private_key) || !isB64(backup.salt, 64) || !isB64(backup.iv, 64))
        return json({ error: "Dữ liệu không hợp lệ" }, 400);
      if (method === "answer") { if (!(await answerOk())) return fail(); }
      else if (method === "otp") {
        if (!(await otpOk())) return fail();
        const pk = public_key;
        if (!pk || pk.kty !== "EC" || pk.crv !== "P-256" || typeof pk.x !== "string" || typeof pk.y !== "string") return json({ error: "Thiếu khoá mới" }, 400);
      } else return json({ error: "Phương thức không hợp lệ" }, 400);

      const { error: e1 } = await db.auth.admin.updateUserById(r.user_id, { password });
      if (e1) return json({ error: e1.message }, 400);
      await db.from("hd_key_backups").upsert({ user_id: r.user_id, enc_private_key: backup.enc_private_key, salt: backup.salt, iv: backup.iv });
      const upd: Record<string, unknown> = { failed: 0, locked_until: null, otp_hash: null, otp_expires: null };
      if (method === "otp") {
        await db.from("hd_profiles").update({ public_key: { kty: "EC", crv: "P-256", x: public_key.x, y: public_key.y } }).eq("id", r.user_id);
        Object.assign(upd, { question: null, answer_hash: null, rec_enc: null, rec_salt: null, rec_iv: null }); // khoá cũ không còn dùng
      }
      await db.from("hd_recovery").update(upd).eq("user_id", r.user_id);
      await db.from("hd_push_subs").delete().eq("user_id", r.user_id);
      return json({ ok: true });
    }
    return json({ error: "action" }, 400);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
