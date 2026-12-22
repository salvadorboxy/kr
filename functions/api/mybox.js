// Cloudflare Pages Function: functions/api/mybox.js
// Endpoint: https://salvador-studio.pages.dev/api/mybox
// Naver MYBOX Open API v1 CORS Proxy (List / Create Folder / 2-Step File Upload with Overwrite)

const MYBOX_ORIGIN = "https://open-api.mybox.naver.com";

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "*";
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function jsonResp(request, obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(request)
    }
  });
}

export async function onRequest(context) {
  const { request } = context;
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  if (request.method === "GET" && url.searchParams.get("action") === "ping") {
    return jsonResp(request, { ok: true, service: "mybox-proxy", version: "Ver.1.08" });
  }

  if (request.method !== "POST") {
    return jsonResp(request, { ok: false, error: "Method Not Allowed" }, 405);
  }

  const contentType = request.headers.get("Content-Type") || "";

  // Mode A: 2-Step File Upload (multipart/form-data)
  if (contentType.includes("multipart/form-data")) {
    try {
      const form = await request.formData();
      const token = String(form.get("token") || "").trim();
      const fileName = String(form.get("fileName") || "").trim();
      const parentId = String(form.get("parentId") || "").trim();
      const isOverwrite = String(form.get("isOverwrite") ?? "true") !== "false";
      const file = form.get("file");

      if (!token) return jsonResp(request, { ok: false, error: "MYBOX 토큰(PAT)이 필요합니다." }, 400);
      if (!file || typeof file.arrayBuffer !== "function") {
        return jsonResp(request, { ok: false, error: "업로드할 파일 데이터가 없습니다." }, 400);
      }

      const finalName = fileName || file.name || "untitled.html";
      const buf = await file.arrayBuffer();
      const fileSize = buf.byteLength;

      // Step 1: POST /v1/drive/files -> get uploadUrl
      const createBody = { fileName: finalName, fileSize, isOverwrite };
      if (parentId) createBody.parentId = parentId;

      const step1Res = await fetch(`${MYBOX_ORIGIN}/v1/drive/files`, {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(createBody)
      });

      const step1Text = await step1Res.text();
      let step1Json = null;
      try { step1Json = JSON.parse(step1Text); } catch (_) {}

      if (!step1Res.ok || !step1Json || !step1Json.uploadUrl) {
        return jsonResp(request, {
          ok: false,
          step: 1,
          status: step1Res.status,
          error: (step1Json && (step1Json.message || step1Json.code)) || step1Text.slice(0, 300)
        }, step1Res.status || 502);
      }

      const uploadUrl = String(step1Json.uploadUrl);
      if (!uploadUrl.startsWith("https://")) {
        return jsonResp(request, { ok: false, error: "유효하지 않은 uploadUrl 응답" }, 502);
      }

      // Step 2: POST multipart/form-data with Filedata to uploadUrl
      const uploadForm = new FormData();
      const blob = new Blob([buf], { type: file.type || "text/html;charset=utf-8" });
      uploadForm.append("Filedata", blob, finalName);

      const step2Res = await fetch(uploadUrl, {
        method: "POST",
        body: uploadForm
      });

      const step2Text = await step2Res.text();
      let step2Json = null;
      try { step2Json = JSON.parse(step2Text); } catch (_) {}

      if (!step2Res.ok) {
        return jsonResp(request, {
          ok: false,
          step: 2,
          status: step2Res.status,
          error: (step2Json && (step2Json.message || step2Json.code)) || step2Text.slice(0, 300)
        }, step2Res.status || 502);
      }

      return jsonResp(request, {
        ok: true,
        fileName: finalName,
        fileSize,
        parentId: parentId || "root",
        isOverwrite,
        result: step2Json || step2Text
      });
    } catch (err) {
      return jsonResp(request, { ok: false, error: err && err.message ? err.message : String(err) }, 500);
    }
  }

  // Mode B: General JSON API Relay (List root/folder resources, create folder, verify token)
  try {
    const payload = await request.json();
    const token = String(payload.token || "").trim();
    const method = String(payload.method || "GET").toUpperCase();
    const apiPath = String(payload.path || "").trim();

    if (!token) return jsonResp(request, { ok: false, error: "MYBOX 토큰(PAT)이 필요합니다." }, 400);
    if (!apiPath.startsWith("/v1/")) {
      return jsonResp(request, { ok: false, error: "허용되지 않은 API 경로입니다." }, 400);
    }

    const fetchOpts = {
      method,
      headers: { "Authorization": `Bearer ${token}` }
    };
    if (method !== "GET" && method !== "HEAD" && payload.body !== undefined) {
      fetchOpts.headers["Content-Type"] = "application/json";
      fetchOpts.body = JSON.stringify(payload.body);
    }

    const upRes = await fetch(`${MYBOX_ORIGIN}${apiPath}`, fetchOpts);
    const upText = await upRes.text();
    let upJson = null;
    try { upJson = JSON.parse(upText); } catch (_) {}

    return jsonResp(request, {
      ok: upRes.ok,
      status: upRes.status,
      data: upJson !== null ? upJson : upText
    }, upRes.status);
  } catch (err) {
    return jsonResp(request, { ok: false, error: err && err.message ? err.message : String(err) }, 500);
  }
}
