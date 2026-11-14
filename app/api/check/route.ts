import { NextRequest, NextResponse } from "next/server";
import {
  AdditiveCheckResult,
  GeminiRequestError,
  GEMINI_MODEL_PRIORITY,
  generateWithGeminiFallback,
  getSafeGeminiFailure,
  getGeminiModel,
} from "@/lib/gemini";

export const maxDuration = 45;
export const dynamic = "force-dynamic";

const SYSTEM_PROMPT = `あなたは日本の食品添加物の専門家です。
ユーザーが提示する食品の原材料名を分析し、以下のJSON形式のみで回答してください。
マークダウンや説明文は一切不要です。JSONのみを返してください。

{
  "judgment": "safe" | "danger",
  "detected_additives": [
    {
      "name": "添加物名",
      "category": "カテゴリ名",
      "reason": "避けるべき理由（50文字以内）"
    }
  ],
  "safe_ingredients": ["安全な原材料のリスト"],
  "product_category": "単一の基本大分類カテゴリ名（絶対ルール参照）",
  "summary": "全体の判定サマリー（100文字以内）",
  "blog_keyword": "ブログ・EC検索用単語（例：無添加せんべい）"
}

【product_categoryおよびblog_keywordの絶対厳守ルール】
・修飾語（ごま、のり、黒糖、辛口、無塩、淡口、濃口、有機 など）を付加した複合語（例: 「ごませんべい」「のりせんべい」「濃口しょうゆ」「黒糖お菓子」「ごま菓子」等）の出力は【厳禁】とします。
・必ずデータベースの主要キーである単一の大分類基本カテゴリ名（例: 「せんべい」「ポテトチップス」「クッキー」「チョコレート」「しょうゆ」「めんつゆ」「ポン酢」「ドレッシング」「ウインナー」「ハム」「だし」「味噌」「かまぼこ」等）のみを出力してください。
・パッケージの名称が「菓子」「食品」等と抽象的な場合でも、原材料（ごま・米 ➔ せんべい / 馬鈴薯 ➔ ポテトチップス / 小麦粉・砂糖 ➔ クッキー など）から基本大分類カテゴリ名を推測して単一単語で出力してください。

判定基準：
- safe：食品添加物が含まれていない、または完全無添加
- danger：食品添加物が1つ以上含まれている
※画像から原材料名が読み取れない・食品パッケージでない場合は、product_categoryを "不明" とし、summaryを "画像の原材料名を読み取れませんでした。明るくブレのない画像でもう一度お試しください。" としてください。`;

export async function POST(req: NextRequest) {
  // 1. Check GEMINI_API_KEY
  if (!process.env.GEMINI_API_KEY) {
    return NextResponse.json(
      { error: "アクセス集中につき、時間おいて再度お試しください。" },
      { status: 500 }
    );
  }

  try {
    const body = await req.json();
    const { type, imageData, mimeType, text } = body;

    if (!type || (type === "image" && !imageData) || (type === "text" && !text)) {
      return NextResponse.json(
        { error: "原材料名を読み取れませんでした" },
        { status: 400 }
      );
    }

    let promptParts: any[] = [SYSTEM_PROMPT];

    if (type === "image" && imageData) {
      // Remove Base64 prefix if passed full data URL
      const cleanBase64 = imageData.replace(/^data:(image\/\w+);base64,/, "");
      const finalMimeType = mimeType || "image/jpeg";

      promptParts.push({
        inlineData: {
          data: cleanBase64,
          mimeType: finalMimeType,
        },
      });
      promptParts.push("画像の食品原材料名を読み取って分析してください。");
    } else if (type === "text" && text) {
      promptParts.push(`原材料名:\n${text}`);
    }

    const geminiRequest = await generateWithGeminiFallback((modelName, timeoutMs) =>
      getGeminiModel(modelName).generateContent(promptParts, { timeout: timeoutMs }),
    );
    console.info("Gemini request completed", {
      selectedModel: GEMINI_MODEL_PRIORITY[0],
      model: geminiRequest.model,
      attempts: geminiRequest.attempts,
      fallbackOccurred: geminiRequest.fallbackOccurred,
      fallbackModel: geminiRequest.fallbackOccurred ? geminiRequest.model : null,
      finalModel: geminiRequest.model,
      durationMs: geminiRequest.durationMs,
    });
    const responseText = geminiRequest.result.response.text();

    // Clean potential markdown wrap ```json ... ```
    const cleanedText = responseText.replace(/```json/g, "").replace(/```/g, "").trim();

    // Extract JSON object
    const jsonMatch = cleanedText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      return NextResponse.json(
        { error: "原材料名を読み取れませんでした" },
        { status: 400 }
      );
    }

    const parsed: AdditiveCheckResult = JSON.parse(jsonMatch[0]);

    // サニタイズ（配列・初期値の安全保証）処理
    parsed.detected_additives = Array.isArray(parsed.detected_additives) ? parsed.detected_additives : [];
    parsed.safe_ingredients = Array.isArray(parsed.safe_ingredients) ? parsed.safe_ingredients : [];
    parsed.judgment = parsed.judgment || "safe";
    parsed.product_category = parsed.product_category || "不明";
    parsed.summary = parsed.summary || "判定を完了しました。";
    parsed.blog_keyword = parsed.blog_keyword || "";

    if (!parsed.summary) {
      return NextResponse.json(
        { error: "原材料名を読み取れませんでした" },
        { status: 400 }
      );
    }

    return NextResponse.json(parsed);
  } catch (error: unknown) {
    if (error instanceof GeminiRequestError) {
      console.warn("Gemini request failed safely", {
        selectedModel: GEMINI_MODEL_PRIORITY[0],
        classification: error.classification,
        status: error.status,
        attempts: error.attempts,
        fallbackModel:
          error.attempts.find((attempt) => attempt.model !== GEMINI_MODEL_PRIORITY[0])?.model ?? null,
        finalModel: error.attempts.at(-1)?.model ?? null,
        durationMs: error.durationMs,
      });
      const safeFailure = getSafeGeminiFailure(error);
      return NextResponse.json(
        { error: safeFailure.message },
        { status: safeFailure.status }
      );
    }

    if (error instanceof SyntaxError) {
      console.warn("Gemini response JSON parse failed safely");
      return NextResponse.json(
        { error: "原材料名を読み取れませんでした" },
        { status: 400 }
      );
    }

    console.error("Gemini check failed safely", {
      selectedModel: GEMINI_MODEL_PRIORITY[0],
      classification: "unknown",
      fallbackModel: null,
      finalModel: null,
    });
    return NextResponse.json(
      { error: "アクセス集中につき、時間おいて再度お試しください。" },
      { status: 500 }
    );
  }
}
