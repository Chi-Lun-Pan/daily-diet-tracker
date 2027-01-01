import { checkRateLimit, jsonResponse, verifySameOrigin, verifySession } from '../_lib/auth.js';
import { callGeminiGenerateContent, extractGeminiJson, redactSecrets } from '../_lib/gemini.js';

const MAX_IMAGE_DATA_URL_LENGTH = 3 * 1024 * 1024; // ~2.2 MB binary image, safely under Vercel 4.5 MB body limit
const DATA_URL_REGEX = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i;

const LOW_FAT_FRUIT_REGEX = /(柿子|甜柿|水柿|柿餅|橘子|柑橘|茂谷柑|椪柑|柳丁|柳橙|香吉士|葡萄柚|柚子|文旦|蘋果|香蕉|芭樂|番石榴|木瓜|蓮霧|水梨|梨子|水蜜桃|桃子|李子|西瓜|哈密瓜|香瓜|洋香瓜|葡萄|奇異果|草莓|藍莓|芒果|鳳梨|火龍果|百香果|釋迦|棗子|櫻桃|龍眼|荔枝|楊桃|枇杷|小番茄|聖女番茄)/;
const ZERO_FAT_DRINK_REGEX = /(美式|黑咖啡|濃縮咖啡|冰美式|熱美式|綠茶|紅茶|烏龍茶|青茶|麥茶|玄米茶|普洱茶|花茶|四季春|金萱|包種|氣泡水|礦泉水|白開水|無糖茶|冷泡茶|運動飲料|舒跑|寶礦力|沙士|可樂|雪碧|蘋果西打)/;
const HIGH_FAT_EXCLUSION_REGEX = /(酪梨|牛油果|榴槤|椰子|橄欖|鮮奶油|奶油|起司|乳酪|芝士|美乃滋|沙拉醬|凱撒|胡麻|千島|麻醬|優格|堅果|核桃|杏仁|腰果|花生|芝麻|油|炒|煎|炸|酥|派|塔|蛋糕|三明治|鬆餅|冰淇淋|巧克力|奶蓋|奶茶|拿鐵|鮮奶|牛奶|豆漿|豆奶|燕麥奶|椰奶|防彈|可頌|千層|肉燥|滷汁|奶精|歐蕾|卡布|摩卡|瑪奇朵)/;
const ALCOHOL_REGEX = /(啤酒|紅酒|白酒|清酒|威士忌|高粱|調酒|燒酒|梅酒|酒精|沙瓦|氣泡酒)/;
const ZERO_CAL_SWEETENER_REGEX = /(零卡|0卡|無糖|代糖|赤藻糖醇|纖維|膳食纖維|寒天|zero)/i;

const FOOD_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    sourceType: {
      type: 'STRING',
      enum: ['food_photo', 'beverage_photo', 'nutrition_label']
    },
    foodName: { type: 'STRING' },
    labelInfo: { type: 'STRING' },
    items: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING' },
          category: {
            type: 'STRING',
            enum: [
              'fresh_fruit',
              'high_fat_fruit',
              'plain_veg',
              'cooked_veg',
              'plain_carb',
              'protein_lean',
              'protein_medium_fat',
              'fat_sauce_nut',
              'snack_bakery',
              'beverage',
              'mixed_dish'
            ]
          },
          amount: { type: 'NUMBER' },
          unit: {
            type: 'STRING',
            enum: ['g', 'ml']
          },
          protein: { type: 'NUMBER' },
          fat: { type: 'NUMBER' },
          carbs: { type: 'NUMBER' },
          calories: { type: 'NUMBER' }
        },
        required: ['name', 'category', 'amount', 'unit', 'protein', 'fat', 'carbs', 'calories']
      }
    },
    calories: { type: 'NUMBER' },
    protein: { type: 'NUMBER' },
    fat: { type: 'NUMBER' },
    carbs: { type: 'NUMBER' },
    remark: { type: 'STRING' }
  },
  required: ['sourceType', 'foodName', 'labelInfo', 'items', 'calories', 'protein', 'fat', 'carbs', 'remark']
};

function round1(val) {
  return Math.max(0, Math.round((Number(val) || 0) * 10) / 10);
}

function sanitizeAndReconcileFood(parsed, userHint = '') {
  const sourceType = ['food_photo', 'beverage_photo', 'nutrition_label'].includes(parsed?.sourceType)
    ? parsed.sourceType
    : 'food_photo';
  const foodName = String(parsed?.foodName || (sourceType === 'nutrition_label' ? '包裝食品／飲品（依營養標示）' : '辨識餐點')).trim().slice(0, 80);
  const labelInfo = String(parsed?.labelInfo || '').trim().slice(0, 120);
  const rawRemark = String(parsed?.remark || '').trim();
  const contextText = `${foodName} ${labelInfo} ${rawRemark} ${userHint || ''}`;
  const hasAlcohol = ALCOHOL_REGEX.test(contextText);
  const isLabel = sourceType === 'nutrition_label';

  const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];
  const cleanedItems = rawItems
    .map((it) => {
      const name = String(it?.name || '').trim().slice(0, 40);
      if (!name) return null;
      const category = String(it?.category || 'mixed_dish');
      const amount = Math.max(0, Math.round(Number(it?.amount ?? it?.grams) || 0));
      const unit = it?.unit === 'ml' || category === 'beverage' ? 'ml' : 'g';
      const refAmount = amount > 0 ? amount : 150;
      const protein = round1(it?.protein);
      let fat = round1(it?.fat);
      const carbs = round1(it?.carbs);
      let calories = Math.max(0, Math.round(Number(it?.calories) || 0));

      if (!isLabel) {
        const itemHasHighFatCue = HIGH_FAT_EXCLUSION_REGEX.test(name);
        const itemIsAlcohol = ALCOHOL_REGEX.test(name);
        let fatCapped = false;

        // Guard 1: Natural low-fat foods & zero-fat drinks should never have hallucinated high fat
        if (!itemHasHighFatCue && (category === 'fresh_fruit' || LOW_FAT_FRUIT_REGEX.test(name))) {
          const maxFruitFat = round1(Math.max(0.5, refAmount * 0.005));
          if (fat > maxFruitFat) {
            fat = round1(Math.min(fat, Math.max(0.2, refAmount * 0.0025)));
            fatCapped = true;
          }
        } else if (!itemHasHighFatCue && ZERO_FAT_DRINK_REGEX.test(name)) {
          if (fat > 0.5) {
            fat = 0;
            fatCapped = true;
          }
        } else if (!itemHasHighFatCue && category === 'plain_veg') {
          const maxVegFat = round1(Math.max(0.5, refAmount * 0.006));
          if (fat > maxVegFat) {
            fat = round1(Math.min(fat, Math.max(0.2, refAmount * 0.003)));
            fatCapped = true;
          }
        } else if (!itemHasHighFatCue && category === 'plain_carb') {
          const maxCarbFat = round1(Math.max(1.5, refAmount * 0.015));
          if (fat > maxCarbFat) {
            fat = round1(Math.min(fat, Math.max(0.5, refAmount * 0.008)));
            fatCapped = true;
          }
        }

        // Guard 2: Reconcile per-item calories with Atwater formula (4P + 9F + 4C)
        const atwater = Math.round(protein * 4 + fat * 9 + carbs * 4);
        if (!itemIsAlcohol && (fatCapped || atwater > 0)) {
          const diffRatio = calories > 0 ? Math.abs(calories - atwater) / Math.max(calories, atwater) : 1;
          if (fatCapped || calories === 0 || diffRatio > 0.15) {
            calories = atwater;
          }
        }
      }

      return { name, category, amount, unit, protein, fat, carbs, calories };
    })
    .filter(Boolean);

  let protein = round1(parsed?.protein);
  let fat = round1(parsed?.fat);
  let carbs = round1(parsed?.carbs);
  let calories = Math.max(0, Math.round(Number(parsed?.calories) || 0));

  if (isLabel) {
    // Trust exact nutrition-label numbers; only fall back to items sum if top-level numbers are all zero while items exist
    const topAllZero = calories === 0 && protein === 0 && fat === 0 && carbs === 0;
    if (topAllZero && cleanedItems.length > 0) {
      protein = round1(cleanedItems.reduce((s, it) => s + it.protein, 0));
      fat = round1(cleanedItems.reduce((s, it) => s + it.fat, 0));
      carbs = round1(cleanedItems.reduce((s, it) => s + it.carbs, 0));
      calories = Math.round(cleanedItems.reduce((s, it) => s + it.calories, 0));
    }
    const labelAtwater = Math.round(protein * 4 + fat * 9 + carbs * 4);
    if (!hasAlcohol && !ZERO_CAL_SWEETENER_REGEX.test(contextText) && calories === 0 && labelAtwater >= 40) {
      calories = labelAtwater;
    }
  } else {
    if (cleanedItems.length > 0) {
      protein = round1(cleanedItems.reduce((s, it) => s + it.protein, 0));
      fat = round1(cleanedItems.reduce((s, it) => s + it.fat, 0));
      carbs = round1(cleanedItems.reduce((s, it) => s + it.carbs, 0));
      calories = Math.round(cleanedItems.reduce((s, it) => s + it.calories, 0));
    } else if (LOW_FAT_FRUIT_REGEX.test(contextText) && !HIGH_FAT_EXCLUSION_REGEX.test(contextText) && fat > 2) {
      fat = 0.5;
    } else if (ZERO_FAT_DRINK_REGEX.test(contextText) && !HIGH_FAT_EXCLUSION_REGEX.test(contextText) && fat > 1) {
      fat = 0;
    }

    const totalAtwater = Math.round(protein * 4 + fat * 9 + carbs * 4);
    if (!hasAlcohol && totalAtwater > 0) {
      const diffRatio = calories > 0 ? Math.abs(calories - totalAtwater) / Math.max(calories, totalAtwater) : 1;
      if (calories === 0 || diffRatio > 0.12) {
        calories = totalAtwater;
      }
    }
  }

  let finalRemark = rawRemark;
  if (isLabel) {
    const header = labelInfo ? `【營養標示讀取】${labelInfo}` : '【營養標示讀取】';
    finalRemark = rawRemark ? `${header}\n${rawRemark}` : header;
  } else if (cleanedItems.length > 0) {
    const breakdown = cleanedItems
      .slice(0, 6)
      .map((it) => `${it.name}${it.amount > 0 ? `(${it.amount}${it.unit})` : ''} ${it.calories}kcal`)
      .join('｜');
    const prefix = `【逐項估算】${breakdown}`;
    finalRemark = rawRemark ? `${prefix}\n${rawRemark}` : prefix;
  }

  return {
    sourceType,
    foodName,
    calories,
    protein,
    fat,
    carbs,
    remark: finalRemark.slice(0, 480)
  };
}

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
      ? `\n\n【使用者補充說明（最高優先依據，請務必以此為準再結合照片精算）】：\n「${userHint}」`
      : '';

    const promptText = `你是一位嚴謹的台灣臨床營養師，精通衛福部「台灣食品營養成分資料庫」、USDA 營養表，以及台灣包裝食品／飲品的「營養標示」判讀。請先判斷這張照片屬於以下哪一種情境，並精準回傳完整一份（100% 整份餐點／整瓶／整包）的營養成分（系統會再依使用者設定的食用比例自動換算實際攝取量）。${hintInstruction}

【情境 A：直接拍攝「營養標示／成分標籤」（sourceType = "nutrition_label"）】
- 若照片中包含清楚或部分清楚的「營養標示」表格（即使是瓶身背面、包裝側面、無食物畫面），請直接 **精準讀取標示上的印刷數字**，不要憑空猜測！
- **台灣營養標示最重要的換算規則**：
  1. 仔細讀出「每一份量（g 或 ml）」與「本包裝含 X 份」。
  2. 讀取「每份」欄位（注意不要跟「每 100 毫升／每 100 公克」欄位搞混！）。
  3. **整包／整瓶數值 ＝ 每份數值 × 本包裝含份數**（除非使用者補充說明只吃 1 份或指定 ml 數）。
  4. 若只看得到「每 100ml／100g」與總容量，請用 \`(總容量 / 100) × 每100單位數值\` 精算。
  5. \`labelInfo\` 必須寫明換算算式，例如：\`每份 250ml × 本包裝含 2 份 = 整瓶 500ml\`；若只看得到標籤看不到品名，\`foodName\` 可依品名欄或寫「包裝飲品／食品（依營養標示）」。

【情境 B：拍攝「飲品／瓶裝飲料／超商咖啡／手搖飲」（sourceType = "beverage_photo"）】
- 辨識品牌、品名、杯型／容量（ml）與甜度／配料：
  - 無糖茶、黑咖啡、冰美式、氣泡水：熱量約 0~15 kcal，**脂肪為 0g**。
  - 超商大杯無糖拿鐵（約 480ml，牛奶約 320ml）：約 190~220 kcal（蛋白 10g、脂肪 10~11g、碳水 15g）。
  - 無糖豆漿（400~450ml）：約 140~175 kcal（蛋白 14~18g、脂肪 6~8g、碳水 6~10g）；有糖豆漿則增加糖分碳水。
  - 手搖飲（中杯 500ml / 大杯 700ml）：依可見配料（珍珠、椰果、奶蓋、鮮奶）與甜度（微糖約 15~20g 糖、半糖 25~35g、全糖 45~60g）合理估算；純茶類不可虛報脂肪。

【情境 C：拍攝「一般餐點／水果／點心」（sourceType = "food_photo"）】
1. **先拆解再加總**：將照片中每一個食物項目寫入 \`items\`，估算合理可食部重量（g 或 ml）、蛋白質、脂肪、碳水與熱量；總計必須等於 \`items\` 加總。
2. **天然低脂食物不可虛報脂肪**：
   - 新鮮水果（柿子／甜柿、橘子、柳丁、蘋果、香蕉、芭樂、蓮霧、木瓜、葡萄、奇異果、番茄、西瓜等，僅酪梨、椰子肉、榴槤除外）脂肪極低（每 100g 僅約 0.1~0.4g），單顆脂肪約 0.1~0.5g，**絕不可誤報為數克或十幾克脂肪**！
   - 水煮／生食蔬菜、白飯、清麵、蒸地瓜脂肪皆接近 0~0.5g。切勿將果皮反光或果肉色澤誤判為油脂、起司或炸物。
3. **熱量與三大營養素數學一致**：非營養標示照片中，每一項與總計須符合 \`calories ≈ protein × 4 + fat × 9 + carbs × 4\`（誤差 ±10% 內）。
4. **台灣常見份量基準**：甜柿 1 顆可食部約 150~200g（105~140 kcal，脂肪 0.3g）；橘子 1 顆去皮約 100~130g（45~60 kcal，脂肪 0.2g）；白飯 1 碗 160~200g（260~320 kcal，脂肪 0.5g）；茶葉蛋 1 顆 55g（75 kcal，蛋白 7g、脂肪 5g）。
5. \`remark\` 寫 15~50 字簡短點評即可（系統會自動附上逐項估算或標示換算資訊）。`;

    const requestBody = {
      contents: [{
        parts: [
          { text: promptText },
          { inlineData: { mimeType, data: base64Data } }
        ]
      }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: FOOD_RESPONSE_SCHEMA,
        temperature: 0.1
      }
    };

    const { data, usedModel, keySource } = await callGeminiGenerateContent(requestBody, modelPref, user.email);
    const parsed = extractGeminiJson(data);
    const result = sanitizeAndReconcileFood(parsed, userHint);

    return jsonResponse({
      ...result,
      usedModel,
      keySource
    });
  } catch (err) {
    console.error('[api/ai/analyze-food] error:', redactSecrets(err?.message || err));
    return jsonResponse({ error: redactSecrets(err?.message || 'AI 餐點辨識失敗') }, 500);
  }
}
