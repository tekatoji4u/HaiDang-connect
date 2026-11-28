// Supabase Edge Function: hd-notify
// Gửi thông báo đẩy (Web Push) tới người nhận. KHÔNG chứa nội dung tin nhắn.
// Khoá VAPID đọc từ bảng hd_config (chỉ service role truy cập được).
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

let vapidReady = false;
async function ensureVapid(admin: ReturnType<typeof createClient>) {
  if (vapidReady) return;
  const { data } = await admin.from("hd_config").select("key,value").in("key", ["vapid_public", "vapid_private", "vapid_subject"]);
  const c = Object.fromEntries((data ?? []).map((r: { key: string; value: string }) => [r.key, r.value]));
  webpush.setVapidDetails(c.vapid_subject ?? "mailto:admin@example.com", c.vapid_public, c.vapid_private);
  vapidReady = true;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const userClient = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return json({ error: "unauthorized" }, 401);

    const { to, kind, conversation_id } = await req.json();
    if (!to || !conversation_id || !["message", "call"].includes(kind)) return json({ error: "bad request" }, 400);

    // RLS: chỉ thấy cuộc trò chuyện mình tham gia → chặn gửi thông báo rác
    const { data: conv } = await userClient.from("hd_conversations")
      .select("id,user_a,user_b").eq("id", conversation_id).maybeSingle();
    if (!conv || ![conv.user_a, conv.user_b].includes(to) || to === user.id) return json({ error: "forbidden" }, 403);

    const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    await ensureVapid(admin);
    const [{ data: me }, { data: rcpt }, { data: subs }] = await Promise.all([
      admin.from("hd_profiles").select("username,display_name").eq("id", user.id).single(),
      admin.from("hd_profiles").select("hide_push_sender").eq("id", to).single(),
      admin.from("hd_push_subs").select("id,endpoint,p256dh,auth").eq("user_id", to),
    ]);
    if (!subs?.length) return json({ sent: 0 });

    const who = rcpt?.hide_push_sender ? "" : (me?.display_name || "@" + me?.username);
    const body = kind === "call"
      ? (who ? `${who} đang gọi cho bạn` : "Bạn có cuộc gọi đến")
      : (who ? `Tin nhắn mới từ ${who}` : "Bạn có tin nhắn mới");
    const payload = JSON.stringify({
      title: "Hải Đăng",
      body,
      tag: kind === "call" ? "call-" + conversation_id : "msg-" + conversation_id,
      url: `./?c=${conversation_id}`,
      kind,
    });

    let sent = 0;
    await Promise.all(subs.map(async (s) => {
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          payload,
          { TTL: kind === "call" ? 45 : 86400, urgency: "high" },
        );
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await admin.from("hd_push_subs").delete().eq("id", s.id);
      }
    }));
    return json({ sent });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
