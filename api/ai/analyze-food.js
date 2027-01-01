import { checkRateLimit, jsonResponse, verifySameOrigin, verifySession } from '../_lib/auth.js';
import { callGeminiGenerateContent, extractGeminiJson, redactSecrets } from '../_lib/gemini.js';

const MAX_IMAGE_DATA_URL_LENGTH = 3 * 1024 * 1024; // ~2.2 MB binary image, safely under Vercel 4.5 MB body limit
const DATA_URL_REGEX = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i;

export async function POST(request) {
  try {
    if (!verifySameOrigin(request)) {
      return jsonResponse({ error: '跨站來源不被允許' }, 403);
    }

    const user = verifySession(request);
    if (!user) {
      return jsonResponse({ error: '請先使用授權的 Google 帳號登入' }, 401);
    }

    const rate = checkRateLimit(user.email);
    if (!rate.allowed) {
      return jsonResponse(
        { error: `AI 呼叫過於頻繁，請於 ${rate.retryAfterSec} 秒後再試` },
        429,
        { 'Retry-After': String(rate.retryAfterSec) }
      );
    }

    const body = await request.json().catch(() => null);
    if (!body || typeof body.imageDataUrl !== 'string') {
      return jsonResponse({ error: '缺少餐點圖片資料' }, 400);
    }
    if (body.imageDataUrl.length > MAX_IMAGE_DATA_URL_LENGTH) {
      return jsonResponse({ error: '圖片檔案過大，請壓縮後再上傳' }, 413);
    }

    const match = body.imageDataUrl.match(DATA_URL_REGEX);
    if (!match) {
      return jsonResponse({ error: '圖片格式僅支援 JPEG、PNG 或 WebP' }, 400);
    }

    const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
    const base64Data = match[2];
    const userHint = typeof body.userHint === 'string' ? body.userHint.trim().slice(0, 300) : '';
    const modelPref = typeof body.model === 'string' ? body.model : 'auto';

    const hintInstruction = userHint
      ? `\n\n使用者補充的品項與份量說明（請優先參考此說明，結合照片進行更精準的辨識與營養素估算）：\n「${userHint}」`
      : '';

    const promptText = `你是一位專業的台灣營養師。請仔細辨識這張食物照片中的完整餐點內容，估算這份完整餐點的總熱量與三大營養素。${hintInstruction}

請嚴格遵守以下 JSON 格式回覆（不要加 markdown 標記或任何多餘文字）：
{
  "foodName": "繁體中文簡潔食物名稱（30字內，例如：滷雞腿便當含三配菜與白飯）",
  "calories": 整數預估熱量kcal,
  "protein": 數字預估蛋白質克數(可到小數第一位),
  "fat": 數字預估脂肪克數(可到小數第一位),
  "carbs": 數字預估碳水化合物克數(可到小數第一位),
  "remark": "簡短營養點評與份量假設（繁體中文，45字內）"
}`;

    const requestBody = {
      contents: [{
        parts: [
          { text: promptText },
          { inlineData: { mimeType, data: base64Data } }
        ]
      }],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.2
      }
    };

    const { data, usedModel } = await callGeminiGenerateContent(requestBody, modelPref);
    const parsed = extractGeminiJson(data);

    return jsonResponse({
      foodName: String(parsed.foodName || '辨識餐點').slice(0, 80),
      calories: Math.max(0, Math.round(Number(parsed.calories) || 0)),
      protein: Math.max(0, Math.round((Number(parsed.protein) || 0) * 10) / 10),
      fat: Math.max(0, Math.round((Number(parsed.fat) || 0) * 10) / 10),
      carbs: Math.max(0, Math.round((Number(parsed.carbs) || 0) * 10) / 10),
      remark: String(parsed.remark || '').slice(0, 200),
      usedModel
    });
  } catch (err) {
    console.error('[api/ai/analyze-food] error:', redactSecrets(err?.message || err));
    return jsonResponse({ error: redactSecrets(err?.message || 'AI 餐點辨識失敗') }, 500);
  }
}
