import { GetObjectCommand, PutObjectCommand, S3Client } from "npm:@aws-sdk/client-s3@3.637.0";
import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner@3.637.0";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, x-client-info, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json"
};

const MAX_VIDEO_FILE_SIZE = 5 * 1024 * 1024 * 1024;

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

Deno.serve(async request => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse({ error: "Method not allowed." }, 405);

  try {
    const body = await request.json();
    const action = body.action;

    const endpoint = Deno.env.get("B2_ENDPOINT")?.trim();
    const region = Deno.env.get("B2_REGION")?.trim();
    const bucket = Deno.env.get("B2_BUCKET_NAME")?.trim();
    const accessKeyId = Deno.env.get("B2_KEY_ID")?.trim();
    const secretAccessKey = Deno.env.get("B2_APP_KEY")?.trim();

    if (!endpoint || !region || !bucket || !accessKeyId || !secretAccessKey) {
      console.error("Video signing is missing one or more B2 secrets.");
      return jsonResponse({ error: "Video uploads and playback are not configured yet." }, 503);
    }

    let endpointUrl: URL;
    try {
      endpointUrl = new URL(endpoint);
    } catch {
      return jsonResponse({ error: "B2_ENDPOINT must be a valid HTTPS endpoint." }, 503);
    }
    if (endpointUrl.protocol !== "https:") {
      return jsonResponse({ error: "B2_ENDPOINT must use HTTPS." }, 503);
    }
    const s3 = new S3Client({
      endpoint: endpointUrl.toString().replace(/\/$/, ""),
      region,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey }
    });

    if (action === "upload") {
      const { fileName, fileType, fileSize } = body;
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const groupTitle = typeof body.groupTitle === "string" ? body.groupTitle.trim() : "";

      if (typeof fileName !== "string" || !fileName.trim() || fileName.length > 255) {
        return jsonResponse({ error: "Choose a video with a valid file name." }, 400);
      }
      if (typeof fileType !== "string" || !/^video\/[\w.+-]+$/i.test(fileType)) {
        return jsonResponse({ error: "The selected file is not a supported video type." }, 400);
      }
      if (!Number.isSafeInteger(fileSize) || fileSize < 1 || fileSize > MAX_VIDEO_FILE_SIZE) {
        return jsonResponse({ error: "Videos must be 5 GB or smaller." }, 400);
      }
      if (title.length > 255) return jsonResponse({ error: "Video titles must be 255 characters or fewer." }, 400);
      if (groupTitle.length < 1 || groupTitle.length > 255) {
        return jsonResponse({ error: "Enter an upload group title between 1 and 255 characters." }, 400);
      }

      const extension = fileName.match(/\.([a-z0-9]{1,10})$/i)?.[1].toLowerCase();
      const fileKey = `videos/${crypto.randomUUID()}${extension ? `.${extension}` : ""}`;
      const uploadUrl = await getSignedUrl(
        s3,
        new PutObjectCommand({ Bucket: bucket, Key: fileKey, ContentType: fileType }),
        { expiresIn: 900 }
      );

      return jsonResponse({ uploadUrl, fileKey, title: title || fileName });
    }

    if (action === "watch") {
      const fileKey = typeof body.fileKey === "string" ? body.fileKey : "";
      if (!/^videos\/[0-9a-f-]{36}(?:\.[a-z0-9]{1,10})?$/i.test(fileKey)) {
        return jsonResponse({ error: "That video key is not valid." }, 400);
      }

      const watchUrl = await getSignedUrl(
        s3,
        new GetObjectCommand({ Bucket: bucket, Key: fileKey }),
        { expiresIn: 4 * 60 * 60 }
      );
      return jsonResponse({ watchUrl });
    }

    if (action === "download") {
      const fileKey = typeof body.fileKey === "string" ? body.fileKey : "";
      const fileName = typeof body.fileName === "string" ? body.fileName.trim().slice(0, 180) : "video";
      if (!/^videos\/[0-9a-f-]{36}(?:\.[a-z0-9]{1,10})?$/i.test(fileKey)) {
        return jsonResponse({ error: "That video key is not valid." }, 400);
      }
      const safeName = fileName.replace(/[^\w.\-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "video";
      const downloadUrl = await getSignedUrl(
        s3,
        new GetObjectCommand({
          Bucket: bucket,
          Key: fileKey,
          ResponseContentDisposition: `attachment; filename="${safeName}"`
        }),
        { expiresIn: 4 * 60 * 60 }
      );
      return jsonResponse({ downloadUrl });
    }

    return jsonResponse({ error: "Action must be upload, watch, or download." }, 400);
  } catch (error) {
    console.error("Could not prepare the B2 video URL:", error);
    return jsonResponse({ error: "Could not prepare this video request. Please try again." }, 500);
  }
});
