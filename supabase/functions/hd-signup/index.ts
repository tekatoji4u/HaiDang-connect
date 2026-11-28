// Supabase Edge Function: hd-signup
// Tạo tài khoản theo tên người dùng (không phụ thuộc cài đặt "Confirm email" của project),
// lưu câu hỏi bảo mật + email khôi phục (tuỳ chọn). Client chỉ gửi mật khẩu đã băm.
import { admin, cors, DOMAIN, isB64, isEmail, isHex64, isUser, json, slowHash } from "./util.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  try {
    const { username, password, recovery, email } = await req.json();
    const u = String(username ?? "").toLowerCase();
    if (!isUser(u)) return json({ error: "Tên người dùng không hợp lệ" }, 400);
    if (!isHex64(password)) return json({ error: "Dữ liệu không hợp lệ" }, 400);
    if (email && !isEmail(email)) return json({ error: "Email không hợp lệ" }, 400);
    let rec: Record<string, string> | null = null;
    if (recovery) {
      const { question, verifier, rec_enc, rec_salt, rec_iv } = recovery;
      if (typeof question !== "string" || question.trim().length < 3 || question.length > 160 || !isHex64(verifier) ||
          !isB64(rec_enc) || !isB64(rec_salt, 64) || !isB64(rec_iv, 64)) return json({ error: "Câu hỏi bảo mật không hợp lệ" }, 400);
      rec = { question: question.trim(), answer_hash: await slowHash(verifier), rec_enc, rec_salt, rec_iv };
    }

    const db = admin();
    const { data: taken } = await db.from("hd_profiles").select("id").eq("username", u).maybeSingle();
    if (taken) return json({ error: "Tên người dùng này đã có người sử dụng" }, 409);

    const { data, error } = await db.auth.admin.createUser({
      email: `${u}@${DOMAIN}`, password, email_confirm: true, user_metadata: { app: "haidang-connect", username: u },
    });
    if (error) {
      const dup = /already|exists|registered/i.test(error.message);
      return json({ error: dup ? "Tên người dùng này đã có người sử dụng" : error.message }, dup ? 409 : 400);
    }
    const { error: e2 } = await db.from("hd_recovery").insert({
      user_id: data.user.id, username: u, email: email ? String(email).trim().toLowerCase() : null, ...(rec ?? {}),
    });
    if (e2) { await db.auth.admin.deleteUser(data.user.id); return json({ error: "Không lưu được thông tin khôi phục" }, 500); }
    return json({ ok: true });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
