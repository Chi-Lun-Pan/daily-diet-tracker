import { checkRateLimit, jsonResponse, verifySameOrigin, verifySession } from '../_lib/auth.js';
import { callGeminiGenerateContent, extractGeminiJson, redactSecrets } from '../_lib/gemini.js';

const MAX_IMAGE_DATA_URL_LENGTH = 3 * 1024 * 1024; // ~2.2 MB binary image, safely under Vercel 4.5 MB body limit
const DATA_URL_REGEX = /^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i;

// Category recognition patterns (Taiwan FDA / USDA grounded)
const LOW_FAT_FRUIT_REGEX = /(柿子|甜柿|水柿|柿餅|橘子|柑橘|茂谷柑|椪柑|柳丁|柳橙|香吉士|葡萄柚|柚子|文旦|蘋果|香蕉|芭樂|番石榴|木瓜|蓮霧|水梨|梨子|水蜜桃|桃子|李子|西瓜|哈密瓜|香瓜|洋香瓜|葡萄|奇異果|草莓|藍莓|芒果|鳳梨|火龍果|百香果|釋迦|棗子|櫻桃|龍眼|荔枝|楊桃|枇杷|小番茄|聖女番茄)/;
const DRIED_FRUIT_REGEX = /(果乾|柿餅|葡萄乾|蔓越莓乾|紅棗乾|蜜餞)/;
const ZERO_FAT_DRINK_REGEX = /(美式|黑咖啡|濃縮咖啡|冰美式|熱美式|綠茶|紅茶|烏龍茶|青茶|麥茶|玄米茶|普洱茶|花茶|四季春|金萱|包種|氣泡水|礦泉水|白開水|無糖茶|冷泡茶|運動飲料|舒跑|寶礦力|沙士|可樂|雪碧|蘋果西打)/;
const UNSWEETENED_ZERO_CAL_DRINK_REGEX = /(無糖|黑咖啡|美式|濃縮咖啡|氣泡水|礦泉水|白開水|冷泡茶)/;
const MILK_COFFEE_SOY_REGEX = /(卡布奇諾|拿鐵|歐蕾|鮮奶|牛奶|豆漿|豆奶|鮮奶茶)/;
const PLAIN_EGG_REGEX = /(水煮蛋|茶葉蛋|溫泉蛋|溏心蛋|蒸蛋|白煮蛋)/;
const LEAN_PROTEIN_REGEX = /(雞胸|舒肥雞|水煮雞|蛋白|鯛魚|鱈魚|鱸魚|蝦仁|白蝦|草蝦|花枝|透抽|中卷|小卷|干貝|蛤蜊|蚵仔|嫩豆腐|板豆腐|中華豆腐|毛豆)/;
const PLAIN_CARB_REGEX = /(白飯|糙米飯|紫米飯|五穀飯|十穀飯|蒸地瓜|烤地瓜|地瓜|番薯|水煮馬鈴薯|白麵|清麵|陽春麵|烏龍麵|冬粉|米粉|白饅頭|吐司)/;
const PLAIN_VEG_REGEX = /(燙青菜|水煮青菜|水煮花椰菜|清蒸蔬菜|生菜|小黃瓜|大番茄|高麗菜|青江菜|空心菜|地瓜葉|菠菜|花椰菜|秋葵|菇|木耳|筍)/;

const HIGH_FAT_EXCLUSION_REGEX = /(酪梨|牛油果|榴槤|椰子|橄欖|鮮奶油|奶油|起司|乳酪|芝士|美乃滋|沙拉醬|凱撒|胡麻|千島|麻醬|優格|堅果|核桃|杏仁|腰果|花生|芝麻|油|炒|煎|炸|酥|脆皮|派|塔|蛋糕|三明治|鬆餅|冰淇淋|巧克力|奶蓋|奶茶|拿鐵|鮮奶|牛奶|豆漿|豆奶|燕麥奶|椰奶|防彈|可頌|千層|肉燥|滷汁|奶精|歐蕾|卡布|摩卡|瑪奇朵|焗烤|培根|五花|雞腿|鮭魚|鯖魚|秋刀魚|三杯|糖醋|蛋餅|蔥油餅|蘿蔔糕|油飯|滷肉|拌麵)/;
const MILK_EXTRA_FAT_REGEX = /(奶蓋|鮮奶油|奶油|起司|摩卡|巧克力|焦糖|榛果|珍珠|波霸|布丁|奶精|防彈|椰奶|冰淇淋)/;
const EGG_COOKED_OIL_REGEX = /(煎|炒|荷包|歐姆|玉子燒|炸|蛋沙拉|美乃滋|肉燥|皮蛋豆腐)/;
const COOKED_VEG_HEAVY_REGEX = /(炸|酥|焗烤|起司|奶油|麻醬|美乃滋|凱撒|培根|五花|扣肉)/;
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

function clampMacro(cur, maxAllowed, fallbackTarget = null) {
  if (cur <= maxAllowed) return { val: cur, adjusted: false };
  const next = fallbackTarget !== null ? Math.min(cur, fallbackTarget) : maxAllowed;
  return { val: round1(next), adjusted: true };
}

function applyCategoryGuards(item) {
  const { name, category, amount } = item;
  const ref = amount > 0 ? amount : 150;
  let { protein, fat, carbs, calories } = item;
  let adjusted = false;

  const hasHighFatCue = HIGH_FAT_EXCLUSION_REGEX.test(name);
  const isAlcohol = ALCOHOL_REGEX.test(name);

  // 1. Fresh low-fat fruits (persimmon, tangerine, apple, banana, guava, etc.)
  if (!hasHighFatCue && (category === 'fresh_fruit' || LOW_FAT_FRUIT_REGEX.test(name))) {
    const f = clampMacro(fat, round1(Math.max(0.5, ref * 0.005)), Math.max(0.2, ref * 0.0025));
    const p = clampMacro(protein, round1(Math.max(2.5, ref * 0.025)));
    const maxCarbRate = DRIED_FRUIT_REGEX.test(name) ? 0.85 : 0.35;
    const c = clampMacro(carbs, round1(Math.max(25, ref * maxCarbRate)));
    if (f.adjusted || p.adjusted || c.adjusted) {
      fat = f.val; protein = p.val; carbs = c.val; adjusted = true;
    }
  }
  // 2. Zero-fat pure drinks (black coffee, Americano, unsweetened tea, sparkling water, soda)
  else if (!hasHighFatCue && ZERO_FAT_DRINK_REGEX.test(name)) {
    if (fat > 0.5) { fat = 0; adjusted = true; }
    if (protein > 1.5) { protein = 0; adjusted = true; }
    if (UNSWEETENED_ZERO_CAL_DRINK_REGEX.test(name) && !/(運動飲料|舒跑|寶礦力|沙士|可樂|雪碧|蘋果西打|含糖|微糖|半糖|全糖|蜂蜜|檸檬蜜)/.test(name)) {
      if (carbs > 2) { carbs = 0.5; adjusted = true; }
    }
  }
  // 3. Milk coffee / Latte / Cappuccino / Milk / Soymilk (without cream/cheese-foam/syrup toppings)
  else if (MILK_COFFEE_SOY_REGEX.test(name) && !MILK_EXTRA_FAT_REGEX.test(name)) {
    const f = clampMacro(fat, round1(Math.max(4.5, ref * 0.042)));
    const p = clampMacro(protein, round1(Math.max(5.0, ref * 0.05)));
    const maxCarbRate = /無糖/.test(name) ? 0.065 : 0.14;
    const c = clampMacro(carbs, round1(Math.max(10, ref * maxCarbRate)));
    if (f.adjusted || p.adjusted || c.adjusted) {
      fat = f.val; protein = p.val; carbs = c.val; adjusted = true;
    }
  }
  // 4. Plain boiled / tea eggs (non-fried, non-scrambled)
  else if (PLAIN_EGG_REGEX.test(name) && !EGG_COOKED_OIL_REGEX.test(name)) {
    const f = clampMacro(fat, round1(Math.max(6.5, ref * 0.125)));
    const p = clampMacro(protein, round1(Math.max(8.5, ref * 0.155)));
    const c = clampMacro(carbs, round1(Math.max(2.5, ref * 0.035)));
    if (f.adjusted || p.adjusted || c.adjusted) {
      fat = f.val; protein = p.val; carbs = c.val; adjusted = true;
    }
  }
  // 5. Plain / boiled / raw vegetables (without oil/sauce/meat)
  else if (!hasHighFatCue && (category === 'plain_veg' || (PLAIN_VEG_REGEX.test(name) && /(燙|水煮|清蒸|生菜|生食|涼拌無油)/.test(name)))) {
    const f = clampMacro(fat, round1(Math.max(0.6, ref * 0.006)), Math.max(0.2, ref * 0.003));
    const p = clampMacro(protein, round1(Math.max(4.5, ref * 0.05)));
    const c = clampMacro(carbs, round1(Math.max(15, ref * 0.16)));
    if (f.adjusted || p.adjusted || c.adjusted) {
      fat = f.val; protein = p.val; carbs = c.val; adjusted = true;
    }
  }
  // 6. Stir-fried / cooked vegetables (keep real cooking oil, cap absurd fat)
  else if (category === 'cooked_veg' && !COOKED_VEG_HEAVY_REGEX.test(name)) {
    const f = clampMacro(fat, round1(Math.max(10, ref * 0.12)));
    const p = clampMacro(protein, round1(Math.max(6, ref * 0.07)));
    const c = clampMacro(carbs, round1(Math.max(18, ref * 0.2)));
    if (f.adjusted || p.adjusted || c.adjusted) {
      fat = f.val; protein = p.val; carbs = c.val; adjusted = true;
    }
  }
  // 7. Plain un-oiled carbs (white rice, brown rice, steamed sweet potato, plain noodles, mantou)
  else if (!hasHighFatCue && (category === 'plain_carb' || PLAIN_CARB_REGEX.test(name))) {
    const isToast = /吐司/.test(name);
    const maxFatRate = isToast ? 0.05 : 0.018;
    const f = clampMacro(fat, round1(Math.max(isToast ? 3.5 : 1.5, ref * maxFatRate)), Math.max(0.5, ref * (isToast ? 0.035 : 0.008)));
    const p = clampMacro(protein, round1(Math.max(10, ref * 0.13)));
    const maxCarbRate = isToast ? 0.6 : 0.45;
    const c = clampMacro(carbs, round1(Math.max(40, ref * maxCarbRate)));
    if (f.adjusted || p.adjusted || c.adjusted) {
      fat = f.val; protein = p.val; carbs = c.val; adjusted = true;
    }
  }
  // 8. Lean proteins (chicken breast, shrimp, white fish, egg white, tofu, edamame)
  else if (!hasHighFatCue && (category === 'protein_lean' || LEAN_PROTEIN_REGEX.test(name))) {
    const isSoy = /(豆腐|毛豆)/.test(name);
    const f = clampMacro(fat, round1(Math.max(isSoy ? 5.5 : 4.5, ref * (isSoy ? 0.065 : 0.048))));
    const p = clampMacro(protein, round1(Math.max(25, ref * 0.36)));
    const c = clampMacro(carbs, round1(Math.max(isSoy ? 12 : 6, ref * (isSoy ? 0.12 : 0.08))));
    if (f.adjusted || p.adjusted || c.adjusted) {
      fat = f.val; protein = p.val; carbs = c.val; adjusted = true;
    }
  }
  // 9. High-fat fruits (avocado, durian, coconut, olive)
  else if (category === 'high_fat_fruit') {
    const f = clampMacro(fat, round1(Math.max(25, ref * 0.36)));
    const p = clampMacro(protein, round1(Math.max(5, ref * 0.06)));
    if (f.adjusted || p.adjusted) {
      fat = f.val; protein = p.val; adjusted = true;
    }
  }
  // 10. Medium / fatty proteins (drumstick, salmon, steak, pork belly, fried meats)
  else if (category === 'protein_medium_fat') {
    const f = clampMacro(fat, round1(Math.max(25, ref * 0.45)));
    const p = clampMacro(protein, round1(Math.max(28, ref * 0.36)));
    if (f.adjusted || p.adjusted) {
      fat = f.val; protein = p.val; adjusted = true;
    }
  }
  // 11. Bakery / snacks
  else if (category === 'snack_bakery') {
    const f = clampMacro(fat, round1(Math.max(30, ref * 0.48)));
    if (f.adjusted) { fat = f.val; adjusted = true; }
  }

  // Universal Physics Law: total macros cannot physically exceed item weight (for items >= 50g/ml)
  if (amount >= 50) {
    const macroSum = protein + fat + carbs;
    if (macroSum > amount * 1.05) {
      const scale = amount / macroSum;
      protein = round1(protein * scale);
      fat = round1(fat * scale);
      carbs = round1(carbs * scale);
      adjusted = true;
    }
  }

  // Universal Atwater Energy Reconciliation (4P + 9F + 4C)
  const atwater = Math.round(protein * 4 + fat * 9 + carbs * 4);
  if (!isAlcohol && (adjusted || atwater > 0)) {
    const diffRatio = calories > 0 ? Math.abs(calories - atwater) / Math.max(calories, atwater) : 1;
    if (adjusted || calories === 0 || diffRatio > 0.15) {
      calories = atwater;
    }
  }

  return { ...item, protein, fat, carbs, calories };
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
      const baseItem = {
        name,
        category,
        amount,
        unit,
        protein: round1(it?.protein),
        fat: round1(it?.fat),
        carbs: round1(it?.carbs),
        calories: Math.max(0, Math.round(Number(it?.calories) || 0))
      };
      return isLabel ? baseItem : applyCategoryGuards(baseItem);
    })
    .filter(Boolean);

  let protein = round1(parsed?.protein);
  let fat = round1(parsed?.fat);
  let carbs = round1(parsed?.carbs);
  let calories = Math.max(0, Math.round(Number(parsed?.calories) || 0));

  if (isLabel) {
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
    } else {
      // Fallback single-item guard if model omitted items[]
      const fallbackGuarded = applyCategoryGuards({
        name: foodName,
        category: sourceType === 'beverage_photo' ? 'beverage' : 'mixed_dish',
        amount: 0,
        unit: sourceType === 'beverage_photo' ? 'ml' : 'g',
        protein,
        fat,
        carbs,
        calories
      });
      protein = fallbackGuarded.protein;
      fat = fallbackGuarded.fat;
      carbs = fallbackGuarded.carbs;
      calories = fallbackGuarded.calories;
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
    const knownKeyTier = body.knownKeyTier === 'free' || body.knownKeyTier === 'paid' ? body.knownKeyTier : '';
    const knownWorkingModel = typeof body.knownWorkingModel === 'string' ? body.knownWorkingModel.trim().slice(0, 80) : '';

    const hintInstruction = userHint
      ? `\n\n【使用者補充說明（最高優先依據，請務必以此為準再結合照片精算）】：\n「${userHint}」`
      : '';

    const promptText = `你是一位嚴謹的台灣臨床營養師，精通衛福部「台灣食品營養成分資料庫」、USDA 營養表，以及台灣包裝食品／飲品的「營養標示」判讀。請先判斷這張照片屬於以下哪一種情境，並精準回傳完整一份（100% 整份餐點／整瓶／整包）的營養成分（系統會再依使用者設定的食用比例自動換算實際攝取量）。${hintInstruction}

【情境 A：直接拍攝「營養標示／成分標籤」（sourceType = "nutrition_label"）】
- 若照片中包含清楚或部分清楚的「營養標示」表格（即使是瓶身背面、包裝側面、無食物畫面），請直接 **精準讀取標示上的印刷數字**，不要憑空猜測！
- **台灣營養標示換算規則**：
  1. 讀出「每一份量（g 或 ml）」與「本包裝含 X 份」。
  2. 讀取「每份」欄位（勿與「每 100 毫升／公克」混淆）。
  3. **整包／整瓶數值 ＝ 每份數值 × 本包裝含份數**（除非使用者補充說明只吃 1 份或指定 ml 數）。
  4. \`labelInfo\` 寫明換算算式，例如：\`每份 250ml × 本包裝含 2 份 = 整瓶 500ml\`。

【情境 B：拍攝「飲品／咖啡／手搖飲」（sourceType = "beverage_photo"）】
- 依台灣常見容量與配方估算（全脂牛奶每 100ml 約 64 kcal、蛋白 3.2g、脂肪 3.6g、碳水 4.8g）：
  - 黑咖啡／美式／無糖茶／氣泡水：0~15 kcal，**脂肪 0g**。
  - **無糖卡布奇諾／拿鐵**：中杯 360ml（奶量約 220~250ml）約 140~165 kcal（蛋白 7~8g、脂肪 7~9g、碳水 10~12g）；大杯 480ml（奶量約 320ml）約 190~220 kcal（蛋白 10g、脂肪 10~11g、碳水 15g）。
  - 無糖豆漿 450ml：約 150~175 kcal（蛋白 15~18g、脂肪 6~8g、碳水 6~10g）。
  - 手搖飲（500/700ml）：依甜度加計糖分碳水（微糖 15~20g、半糖 25~35g、全糖 45~60g），純茶類不可虛報脂肪。

【情境 C：拍攝「一般餐點／水果／點心」（sourceType = "food_photo"）】
1. **先逐項拆解再加總**：將每個獨立食物寫入 \`items\`，填正確 \`category\`、合理可食部重量（g/ml）與營養素；總計等於 \`items\` 加總。
2. **各類食物嚴格營養基準（不可虛報脂肪或熱量）**：
   - **新鮮水果**（柿子、橘子、蘋果、香蕉、芭樂等，僅酪梨／椰子／榴槤除外）：脂肪極低（0.1~0.4g/100g）；甜柿 1 顆約 180g（126 kcal，脂肪 0.3g）、橘子 1 顆去皮約 120g（53 kcal，脂肪 0.2g）。
   - **無油澱粉**：白飯 1 碗 180g（290 kcal，蛋白 5g、脂肪 0.5g、碳水 64g）；蒸地瓜 150g（185 kcal，脂肪 0.3g）。
   - **低脂蛋白**：舒肥／水煮雞胸 120g（150 kcal，蛋白 28g、脂肪 2.5g）；蝦仁／鯛魚 100g（脂肪 1~2g）；水煮／茶葉蛋 1 顆 55g（75 kcal，蛋白 7g、脂肪 5g）。
   - **蔬菜**：燙青菜（無肉燥）100g 約 30 kcal（脂肪 ≤ 0.5g）；便當炒青菜 100g 約 75 kcal（含油約 4~6g）。
   - **中／高脂主菜**：滷雞腿可食部 120g 約 250 kcal（脂肪 14~17g）；炸雞腿排約 450~550 kcal（脂肪 25~32g）。
3. **數學一致性**：非營養標示照片須符合 \`calories ≈ protein × 4 + fat × 9 + carbs × 4\`（誤差 ±10% 內），且單項營養素總和不可超過該食物重量。
4. \`remark\` 寫 15~50 字簡短點評即可（系統會自動附上逐項估算或標示換算資訊）。`;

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

    const { data, usedModel, keySource, keyTier } = await callGeminiGenerateContent(requestBody, modelPref, user.email, { knownKeyTier, knownWorkingModel });
    const parsed = extractGeminiJson(data);
    const result = sanitizeAndReconcileFood(parsed, userHint);

    return jsonResponse({
      ...result,
      usedModel,
      keySource,
      keyTier
    });
  } catch (err) {
    console.error('[api/ai/analyze-food] error:', redactSecrets(err?.message || err));
    return jsonResponse({ error: redactSecrets(err?.message || 'AI 餐點辨識失敗') }, 500);
  }
}
