const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Arena-Code",
  "Access-Control-Max-Age": "86400"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8" }
  });
}

function makePrompt(task, round) {
  return [
    "Ты участник AI Arena. Это раунд " + round + ".",
    "Выполни игровое задание ниже самостоятельно.",
    "Отвечай по-русски. Дай конкретный, логичный и реализуемый план.",
    "Не выдумывай факты, ресурсы или условия, которых нет в задании.",
    "Если данных недостаточно, явно укажи допущения.",
    "",
    "ЗАДАНИЕ:",
    task
  ].join("\n");
}

async function askGroq(env, model, prompt) {
  if (!env.GROQ_API_KEY) throw new Error("На Worker не задан секрет GROQ_API_KEY");
  const started = Date.now();
  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + env.GROQ_API_KEY,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: model || env.GROQ_MODEL || "openai/gpt-oss-120b",
      messages: [
        { role: "system", content: "Ты соревнующийся участник интеллектуальной игровой арены. Отвечай точно и по делу." },
        { role: "user", content: prompt }
      ],
      temperature: 0.7,
      max_tokens: 1800
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = data.error?.message || data.message || ("Groq вернул HTTP " + response.status);
    throw new Error(message);
  }
  const text = data.choices?.[0]?.message?.content;
  if (!text) throw new Error("Groq вернул пустой ответ");
  return { text, durationMs: Date.now() - started, model: data.model || model || env.GROQ_MODEL };
}

async function askCloudflare(env, model, prompt) {
  if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) {
    throw new Error("На Worker не заданы секреты CF_ACCOUNT_ID и CF_API_TOKEN");
  }
  const selectedModel = model || env.CF_MODEL || "@cf/meta/llama-3.1-8b-instruct";
  const started = Date.now();
  const url = "https://api.cloudflare.com/client/v4/accounts/" +
    encodeURIComponent(env.CF_ACCOUNT_ID) + "/ai/run/" +
    selectedModel.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + env.CF_API_TOKEN,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      messages: [
        { role: "system", content: "Ты соревнующийся участник интеллектуальной игровой арены. Отвечай точно и по делу." },
        { role: "user", content: prompt }
      ],
      max_tokens: 1800
    })
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || data.success === false) {
    const message = data.errors?.map(x => x.message).join("; ") || data.error || ("Cloudflare вернул HTTP " + response.status);
    throw new Error(message);
  }
  const text = data.result?.response ||
    data.result?.output_text ||
    data.result?.content?.[0]?.text ||
    (typeof data.result === "string" ? data.result : "");
  if (!text) throw new Error("Cloudflare вернул пустой или неизвестный формат ответа");
  return { text, durationMs: Date.now() - started, model: selectedModel };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (url.pathname === "/") {
      return new Response("AI Arena API is running. POST /api/duel", {
        headers: { ...cors, "Content-Type": "text/plain; charset=utf-8" }
      });
    }
    if (url.pathname !== "/api/duel") return json({ error: "Маршрут не найден" }, 404);
    if (request.method !== "POST") return json({ error: "Разрешён только POST" }, 405);

    if (env.ARENA_ACCESS_CODE) {
      const supplied = request.headers.get("X-Arena-Code") || "";
      if (supplied !== env.ARENA_ACCESS_CODE) return json({ error: "Неверный код доступа" }, 401);
    }

    let body;
    try { body = await request.json(); }
    catch { return json({ error: "Некорректный JSON" }, 400); }

    const task = typeof body.task === "string" ? body.task.trim() : "";
    if (!task) return json({ error: "Задание не должно быть пустым" }, 400);
    if (task.length > 12000) return json({ error: "Слишком длинное задание (максимум 12 000 символов)" }, 413);

    const round = Math.max(1, Math.min(99, Number(body.round) || 1));
    const prompt = makePrompt(task, round);
    const [groqResult, cloudflareResult] = await Promise.allSettled([
      askGroq(env, String(body.groqModel || "").slice(0, 120), prompt),
      askCloudflare(env, String(body.cloudflareModel || "").slice(0, 160), prompt)
    ]);

    const normalize = result => result.status === "fulfilled"
      ? result.value
      : { text: "", error: result.reason?.message || "Неизвестная ошибка" };

    return json({
      round,
      groq: normalize(groqResult),
      cloudflare: normalize(cloudflareResult),
      completedAt: new Date().toISOString()
    });
  }
};