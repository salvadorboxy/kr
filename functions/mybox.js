// Cloudflare Pages Function: functions/api/mybox.js
// Endpoint: https://kr-6uz.pages.dev/api/mybox (or https://salvador-studio.pages.dev/api/mybox)
// Naver MYBOX Open API v1 CORS Proxy (Ver.1.11: 204-Safe + Reliable CONFLICT Auto-Overwrite)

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
  // Never pass null-body status (204, 205, 304) with a JSON body
  const safeStatus = (status === 204 || status === 205 || status === 304) ? 200 : (status || 200);
  return new Response(JSON.stringify(obj), {
    status: safeStatus,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(request)
    }
  });
}

function cleanPat(raw) {
  return String(raw || "").trim().replace(/^Bearer\s+/i, "").replace(/\s+/g, "");
}

function normName(s) {
  return String(s || "").trim().normalize("NFC");
}

async function requestMyboxUploadUrl(token, path, bodyObj) {
  const res = await fetch(`${MYBOX_ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(bodyObj)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { res, text, json };
}

async function findAndDeleteExistingMyboxFile(token, parentId, targetFileName) {
  const targetNorm = normName(targetFileName);
  let cursor = "";
  let foundId = "";

  for (let page = 0; page < 20; page++) {
    const qs = new URLSearchParams({ count: "100" });
    if (parentId) qs.set("parentId", parentId);
    if (cursor) qs.set("cursor", cursor);
    const r = await fetch(`${MYBOX_ORIGIN}/v1/drive/resources?${qs.toString()}`, {
      method: "GET",
      headers: { "Authorization": `Bearer ${token}` }
    });
    if (!r.ok) break;
    const d = await r.json().catch(() => null);
    const list = (d && Array.isArray(d.resources)) ? d.resources : [];
    const hit = list.find(it => it && String(it.type || "").toLowerCase() !== "folder" && normName(it.name) === targetNorm);
    if (hit) {
      foundId = String(hit.resourceId || hit.id || "");
      break;
    }
    const nextCur = (d && d.responseMetaData && d.responseMetaData.nextCursor) || "";
    if (!nextCur || nextCur === cursor) break;
    cursor = String(nextCur);
  }

  if (!foundId) return { deleted: false, reason: "not_found" };

  const enc = encodeURIComponent(foundId);
  const attempts = [
    { method: "DELETE", path: `/v1/drive/resources/${enc}` },
    { method: "DELETE", path: `/v1/drive/files/${enc}` },
    { method: "POST", path: `/v1/drive/resources/${enc}/trash`, body: {} },
    { method: "POST", path: `/v1/drive/trash`, body: { resourceIds: [foundId] } }
  ];

  for (const a of attempts) {
    const opts = { method: a.method, headers: { "Authorization": `Bearer ${token}` } };
    if (a.body !== undefined) {
      opts.headers["Content-Type"] = "application/json";
      opts.body = JSON.stringify(a.body);
    }
    const dr = await fetch(`${MYBOX_ORIGIN}${a.path}`, opts);
    if (dr.ok || dr.status === 204) {
      return { deleted: true, resourceId: foundId, via: `${a.method} ${a.path}` };
    }
  }
  return { deleted: false, resourceId: foundId, reason: "delete_failed" };
}

export async function onRequest(context) {
  const { request } = context;
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }

  if (request.method === "GET" && url.searchParams.get("action") === "ping") {
    return jsonResp(request, { ok: true, service: "mybox-proxy", version: "Ver.1.11" });
  }

  if (request.method !== "POST") {
    return jsonResp(request, { ok: false, error: "Method Not Allowed" }, 405);
  }

  const contentType = request.headers.get("Content-Type") || "";

  // Mode A: 2-Step File Upload (multipart/form-data)
  if (contentType.includes("multipart/form-data")) {
    try {
      const form = await request.formData();
      const token = cleanPat(form.get("token"));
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

      const baseBody = { fileName: finalName, fileSize };
      if (parentId) baseBody.parentId = parentId;

      // Step 1: POST /v1/drive/files -> get uploadUrl
      let step1 = await requestMyboxUploadUrl(token, "/v1/drive/files", { ...baseBody, isOverwrite });
      let overwrittenByDelete = false;

      // Handle 409 CONFLICT automatically when isOverwrite is true
      if (!step1.res.ok && step1.res.status === 409 && isOverwrite) {
        // Retry 1: `overwrite: true` field
        const retry1 = await requestMyboxUploadUrl(token, "/v1/drive/files", { ...baseBody, overwrite: true });
        if (retry1.res.ok && retry1.json && retry1.json.uploadUrl) {
          step1 = retry1;
        } else {
          // Retry 2: delete existing conflicting file in parentId, then re-request uploadUrl
          const delRes = await findAndDeleteExistingMyboxFile(token, parentId, finalName);
          if (delRes.deleted) {
            overwrittenByDelete = true;
            step1 = await requestMyboxUploadUrl(token, "/v1/drive/files", baseBody);
          }
        }
      }

      if (!step1.res.ok || !step1.json || !step1.json.uploadUrl) {
        return jsonResp(request, {
          ok: false,
          step: 1,
          status: step1.res.status,
          error: (step1.json && (step1.json.message || step1.json.code)) || step1.text.slice(0, 300)
        }, step1.res.status || 502);
      }

      const uploadUrl = String(step1.json.uploadUrl);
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
        overwrittenByDelete,
        result: step2Json || step2Text
      });
    } catch (err) {
      return jsonResp(request, { ok: false, error: err && err.message ? err.message : String(err) }, 500);
    }
  }

  // Mode B: General JSON API Relay (GET / POST / PUT / PATCH / DELETE on /v1/...)
  try {
    const payload = await request.json();
    const token = cleanPat(payload.token);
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
    const upText = (upRes.status === 204 || upRes.status === 205) ? "" : await upRes.text();
    let upJson = null;
    if (upText) {
      try { upJson = JSON.parse(upText); } catch (_) {}
    }

    return jsonResp(request, {
      ok: upRes.ok,
      status: upRes.status,
      data: upJson !== null ? upJson : upText
    }, upRes.status);
  } catch (err) {
    return jsonResp(request, { ok: false, error: err && err.message ? err.message : String(err) }, 500);
  }
}
