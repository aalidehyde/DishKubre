import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { GoogleGenAI } from "@google/genai";
import enrichedRecipes from "../src/data/recipes.js";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5001;

app.use(cors());
app.use(express.json());
app.get("/", (req, res) => {
  res.send("DishKubre AI server is running!");
});

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

function extractJsonObject(rawText) {
  const cleaned = String(rawText || "")
    .replace(/```json\s*/gi, "")
    .replace(/```\s*/g, "")
    .trim();

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace === -1 || lastBrace === -1 || lastBrace <= firstBrace) {
    console.error("Raw model output without JSON:", rawText);
    throw new Error("Model response did not contain a JSON object.");
  }

  const jsonSlice = cleaned.slice(firstBrace, lastBrace + 1);

  try {
    return JSON.parse(jsonSlice);
  } catch (firstErr) {
    const repaired = jsonSlice
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/}\s*{/g, "},{")
      .replace(/]\s*\[/g, "],[")
      .replace(/"\s*\n\s*"/g, '",\n"')
      .replace(/"\s+"/g, '", "');

    try {
      return JSON.parse(repaired);
    } catch {
      console.error("Failed JSON slice around error:", jsonSlice.slice(0, 1200));
      throw firstErr;
    }
  }
}

function cleanStringArray(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
}

function collectListValues(val) {
  if (!val) return [];
  if (Array.isArray(val)) {
    return val.flatMap((item) => collectListValues(item));
  }
  if (typeof val === "string") {
    return val.split(/,|;|\n/);
  }
  if (typeof val === "object") {
    return Object.entries(val)
      .filter(([, v]) => Boolean(v))
      .map(([k]) => k);
  }
  return [];
}

function normalizeProfile(reqBody = {}) {
  const {
    firstName = "",
    selectedConditions = [],
    otherCondition = "",
    selectedNutritionalNeeds = [],
    otherNutritionalNeed = "",
    selectedIngredients = [],
    otherIngredient = "",
    weeklyBudget = "",
    selectedSex = "",
    age = "",
  } = reqBody;

  const conditionsList = [
    ...collectListValues(selectedConditions),
    ...collectListValues(otherCondition),
  ]
    .map((s) => String(s).trim())
    .filter((s) => s && s.toLowerCase() !== "none");

  const nutritionList = [
    ...collectListValues(selectedNutritionalNeeds),
    ...collectListValues(otherNutritionalNeed),
  ]
    .map((s) => String(s).trim())
    .filter((s) => s && s.toLowerCase() !== "none");

  const ingredientsList = Array.from(
    new Set(
      [...collectListValues(selectedIngredients), ...collectListValues(otherIngredient)]
        .map((s) => String(s).trim())
        .filter((s) => s.length >= 2)
    )
  );

  const numericBudget = Number(String(weeklyBudget || "").replace(/[^0-9.]/g, ""));

  return {
    firstName: String(firstName || "").trim() || "User",
    age: String(age || "").trim() || "Not specified",
    selectedSex: String(selectedSex || "").trim() || "Not specified",
    weeklyBudget: Number.isFinite(numericBudget) && numericBudget > 0 ? numericBudget : 0,
    weeklyBudgetRaw: String(weeklyBudget || "").trim(),
    conditionsList,
    nutritionList,
    ingredientsList,
  };
}

function buildProfilePromptBlock(profile) {
  return `
User Profile:
- Name: ${profile.firstName}
- Age: ${profile.age}
- Sex: ${profile.selectedSex}
- Weekly Food Budget: ${profile.weeklyBudget > 0 ? `${profile.weeklyBudget} Php` : "Not specified"}
- Health Conditions / Allergies: ${profile.conditionsList.length > 0 ? profile.conditionsList.join(", ") : "None"}
- Nutritional Needs: ${profile.nutritionList.length > 0 ? profile.nutritionList.join(", ") : "None"}
- Available Ingredients: ${profile.ingredientsList.length > 0 ? profile.ingredientsList.join(", ") : "Common household staples"}
`.trim();
}

function getConditionAvoidanceRules(healthConditions) {
  const text = healthConditions.join(" ").toLowerCase();
  const rules = [];

  if (
    text.includes("hypertension") ||
    text.includes("high blood") ||
    text.includes("hpn")
  ) {
    rules.push({
      label: "hypertension / high blood pressure",
      avoidTerms: ["bagoong", "tuyo", "daing", "patis", "soy sauce", "processed", "canned"],
    });
  }

  if (
    text.includes("diabetes") ||
    text.includes("blood sugar") ||
    text.includes("pre-diabetes") ||
    text.includes("prediabetes")
  ) {
    rules.push({
      label: "diabetes / blood sugar control",
      avoidTerms: ["condensed milk", "refined sugar", "white sugar", "syrup", "sweetened"],
    });
  }

  if (
    text.includes("cholesterol") ||
    text.includes("heart") ||
    text.includes("cardiovascular")
  ) {
    rules.push({
      label: "heart / cholesterol health",
      avoidTerms: ["chicharon", "lechon", "lard", "deep-fried", "deep fried", "heavy cream"],
    });
  }

  return rules;
}

function isTightWeeklyBudget(profile) {
  if (profile.weeklyBudget > 0 && profile.weeklyBudget < 1500) return true;
  const lower = `${profile.weeklyBudgetRaw} ${profile.weeklyBudget}`.toLowerCase();
  return ["low", "tight", "tipid", "budget"].some((k) => lower.includes(k));
}

async function callGroqJson(systemPrompt, userPrompt, maxTokens = 8192) {
  const groqApiKey = process.env.GROQ_API_KEY?.trim();
  const groqModel = "openai/gpt-oss-20b";

  if (!groqApiKey) {
    throw new Error("GROQ_API_KEY is missing in environment variables.");
  }

  const groqRes = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${groqApiKey}`,
    },
    body: JSON.stringify({
      model: groqModel,
      temperature: 0.7,
      max_completion_tokens: maxTokens,
      reasoning_effort: "low",
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
  });

  const groqData = await groqRes.json();
  if (!groqRes.ok) {
    if (groqData?.error?.failed_generation) {
      console.error("Groq failed_generation:", groqData.error.failed_generation);
    }
    throw new Error(groqData?.error?.message || `Groq API error (${groqRes.status})`);
  }

  return extractJsonObject(groqData.choices?.[0]?.message?.content);
}

// ==================== VERIFIED FILIPINO RECIPE BANK (88 RECIPES) ====================
function buildCatalogFromRecipes(recipeList) {
  return recipeList.map((r) => {
    const ingText = (r.ingredients || []).join(" ").toLowerCase();
    const nameLower = String(r.name || "").toLowerCase();
    const cats = Array.isArray(r.categories) ? r.categories : [];
    const mins = Number(r.minutes) || 30;

    const isBreakfastDish =
      /silog|tapa|champorado|lugaw|arroz caldo|goto|omelet|maruya|bananacue|pastillas|buko pandan|mango sago|pancake|toast|bread rolls|tikoy|carioca/.test(
        `${nameLower} ${ingText}`
      );
    const mealTypes = isBreakfastDish
      ? ["Breakfast", "Lunch"]
      : ["Lunch", "Dinner"];

    const isBudget =
      cats.includes("Tipid Hits") ||
      /monggo|munggo|sardinas|toge|sayote|pechay|lugaw|champorado|okoy|kangkong|talong/.test(
        `${nameLower} ${ingText}`
      );
    const estimatedCostPhp = isBudget ? 45 : mins >= 60 ? 85 : 65;
    const calories = Math.min(620, Math.max(240, 260 + mins * 2));

    const hasHighProtein =
      /chicken|manok|pork|baboy|beef|baka|fish|isda|bangus|tilapia|hipon|shrimp|egg|itlog|tofu|monggo|munggo|tuna/.test(
        `${nameLower} ${ingText}`
      );

    const macros = {
      protein_g: hasHighProtein ? 24 : 11,
      carbs_g:
        /rice|lugaw|arroz|goto|champorado|pasta|spaghetti|macaroni|bihon|palabok|sotanghon|noodles|bread|sando|tikoy|carioca|bananacue|maruya/.test(
          `${nameLower} ${ingText}`
        )
          ? 46
          : 24,
      fat_g:
        /lechon|kawali|fried|pritong|crispy|cream|gata|coconut|butter|mayo|chicharon|wings/.test(
          `${nameLower} ${ingText}`
        )
          ? 22
          : 12,
      sodium_mg: cats.includes("Iwas Asin")
        ? 240
        : /bagoong|tuyo|daing|patis|soy sauce|corned beef|ham|bacon|hotdog|sardinas/.test(
            `${nameLower} ${ingText}`
          )
        ? 580
        : 360,
    };

    const allergens = [];
    if (/shrimp|hipon|alamang|bagoong/.test(ingText)) allergens.push("shrimp");
    if (/peanut|mani/.test(ingText)) allergens.push("peanut");
    if (/\begg\b|eggs|itlog/.test(ingText)) allergens.push("egg");
    if (/milk|gatas|cream|cheese|butter|condensed|evaporated/.test(ingText)) {
      allergens.push("milk");
    }
    if (/fish|bangus|tilapia|isda|tuna|galunggong|lapu-lapu|squid|calamari|crab/.test(ingText)) {
      allergens.push("fish");
    }

    const avoidFor = [];
    if (
      !cats.includes("Iwas Asin") &&
      /bagoong|tuyo|daing|soy sauce|patis|corned beef|ham|bacon|hotdog|sardinas/.test(
        ingText
      )
    ) {
      avoidFor.push("hypertension");
    }
    if (
      !cats.includes("No Sugar") &&
      /sugar|condensed milk|ketchup|sago|buko pandan|bananacue|maruya|pastillas|tikoy|carioca|champorado/.test(
        `${nameLower} ${ingText}`
      )
    ) {
      avoidFor.push("diabetes");
    }
    if (/lechon|chicharon|pork belly|coconut milk|gata|cream|butter|fried/.test(ingText)) {
      avoidFor.push("cholesterol");
    }

    const tags = [
      "protein",
      "iron",
      "fiber",
      ...(isBudget ? ["budget"] : []),
      ...(cats.includes("Iwas Asin") ? ["low-sodium"] : []),
      ...(cats.includes("No Sugar") ? ["diabetes-friendly"] : []),
      ...(!allergens.includes("shrimp") ? ["no-shrimp"] : []),
      ...(!allergens.includes("peanut") ? ["no-peanut"] : []),
    ];

    return {
      id: r.id,
      name: r.name,
      mealTypes,
      categories: cats,
      minutes: mins,
      calories,
      estimatedCostPhp,
      macros,
      tags,
      allergens,
      avoidFor,
      benefits:
        Array.isArray(r.benefits) && r.benefits.length > 0
          ? r.benefits
          : ["Balanced home-cooked meal"],
      image: r.image || `/images/dishes/${r.id}.jpg`,
      ingredients: Array.isArray(r.ingredients) ? r.ingredients : [],
      instructions: Array.isArray(r.instructions) ? r.instructions : [],
    };
  });
}

const VERIFIED_DISHES = buildCatalogFromRecipes(enrichedRecipes);

const CATEGORY_FALLBACK_IMAGES = [
  { keywords: ["silog", "tapa", "tocino", "longganisa"], path: "/images/dishes/default-silog.jpeg" },
  { keywords: ["picadillo", "giniling"], path: "/images/dishes/default-picadillo.jpg" },
  { keywords: ["sayote"], path: "/images/dishes/ginisang-sayote.jpeg" },
  { keywords: ["pechay", "bok choy"], path: "/images/dishes/ginisang-pechay.jpg" },
  { keywords: ["pinakbet", "pakbet"], path: "/images/dishes/pinakbet.jpg" },
  { keywords: ["lumpiang toge", "toge"], path: "/images/dishes/lumpiang-toge.jpg" },
  { keywords: ["lugaw"], path: "/images/dishes/lugaw-with-egg.jpg" },
  { keywords: ["soup", "sabaw", "nilaga", "tinola", "sinigang", "misua", "arroz"], path: "/images/dishes/default-soup.jpg" },
  { keywords: ["ginisang", "gulay", "chop suey", "kalabasa", "ampalaya"], path: "/images/dishes/ginisang-monggo.jpg" },
  { keywords: ["pritong bangus", "bangus"], path: "/images/dishes/pritong-bangus.jpeg" },
  { keywords: ["bistek"], path: "/images/dishes/bistek-tagalog.jpeg" },
  { keywords: ["paksiw", "isda", "tilapia", "fish", "sarciado"], path: "/images/dishes/default-fish.jpg" },
];

const DEFAULT_DISH_IMAGE = "/images/dishes/default-dish.jpg";

function resolveDishImageUrl(rawQuery) {
  const lower = String(rawQuery || "").trim().toLowerCase();
  if (!lower) {
    return DEFAULT_DISH_IMAGE;
  }

  const exactEnriched = enrichedRecipes.find(
    (r) =>
      lower === r.name.toLowerCase() ||
      lower === r.id.toLowerCase() ||
      lower.includes(r.name.toLowerCase()) ||
      r.name.toLowerCase().includes(lower)
  );
  if (exactEnriched?.image) {
    return exactEnriched.image;
  }

  const exactDish = VERIFIED_DISHES.find(
    (d) =>
      lower === d.name.toLowerCase() ||
      lower.includes(d.name.toLowerCase()) ||
      d.name.toLowerCase().includes(lower)
  );
  if (exactDish?.image) {
    return exactDish.image;
  }

  for (const group of CATEGORY_FALLBACK_IMAGES) {
    if (group.keywords.some((kw) => lower.includes(kw))) {
      return group.path;
    }
  }

  return DEFAULT_DISH_IMAGE;
}

function filterVerifiedDishesForProfile(profile) {
  const condText = profile.conditionsList.join(" ").toLowerCase();

  return VERIFIED_DISHES.filter((dish) => {
    if (condText.includes("shrimp") && dish.allergens.includes("shrimp")) return false;
    if (condText.includes("peanut") && dish.allergens.includes("peanut")) return false;
    if (condText.includes("egg") && dish.allergens.includes("egg")) return false;
    if ((condText.includes("milk") || condText.includes("lactose") || condText.includes("dairy")) && dish.allergens.includes("milk")) return false;
    if ((condText.includes("fish") || condText.includes("seafood")) && dish.allergens.includes("fish")) return false;

    if ((condText.includes("hypertension") || condText.includes("high blood")) && dish.avoidFor.includes("hypertension")) return false;
    if (condText.includes("diabetes") && dish.avoidFor.includes("diabetes")) return false;
    if ((condText.includes("cholesterol") || condText.includes("heart")) && dish.avoidFor.includes("cholesterol")) return false;

    return true;
  });
}

function scoreDishForProfile(dish, profile) {
  let score = 0;
  const pantry = profile.ingredientsList.map((i) => i.toLowerCase());
  const needs = profile.nutritionList.join(" ").toLowerCase();
  const dishIngText = dish.ingredients.join(" ").toLowerCase();

  for (const item of pantry) {
    const keyword = item.replace(/-/g, " ");
    if (dishIngText.includes(keyword)) score += 3;
    if (keyword === "ground meat" && (dishIngText.includes("ground pork") || dishIngText.includes("ground beef"))) score += 3;
    if (keyword === "poultry" && dishIngText.includes("chicken")) score += 3;
    if (keyword === "dried fish" && (dishIngText.includes("bangus") || dishIngText.includes("fish"))) score += 3;
  }

  if (needs.includes("iron") && dish.tags.includes("iron")) score += 4;
  if (needs.includes("vitamin d") && dish.tags.includes("vitamin d")) score += 4;
  if (needs.includes("calcium") && dish.tags.includes("calcium")) score += 4;
  if (needs.includes("b12") && dish.tags.includes("vitamin b12")) score += 4;
  if (needs.includes("folic") && dish.tags.includes("folic acid")) score += 4;
  if (needs.includes("protein") && dish.tags.includes("protein")) score += 4;

  if (profile.weeklyBudget > 0 && dish.estimatedCostPhp <= Math.round(profile.weeklyBudget / 21) + 15) {
    score += 2;
  }

  return score;
}

function buildSafetyNoteForDish(dish, profile) {
  const parts = [];
  if (profile.conditionsList.length > 0) {
    parts.push(`Aligned with ${profile.conditionsList.join(", ")}`);
  } else {
    parts.push("Balanced everyday Filipino home meal");
  }
  if (profile.nutritionList.length > 0) {
    parts.push(`supports ${profile.nutritionList[0].toLowerCase()}`);
  }
  return `${parts.join("; ")}.`;
}

app.post("/api/generate-recipe", async (req, res) => {
  try {
    const { prompt = "", previousRecipes: rawPreviousRecipes = [] } = req.body;
    const profile = normalizeProfile(req.body);

    const previousRecipes = Array.isArray(rawPreviousRecipes)
      ? rawPreviousRecipes.map((n) => String(n).trim()).filter(Boolean)
      : [];

    const recipeVarietyRules = `
- REAL NAMED DISHES ONLY (NO INVENTED DESCRIPTIVE TITLES): Suggest ONLY real, established dishes with their actual traditional/common names (e.g., Picadillo, Tortang Giniling, Ginisang Munggo, Ginataang Kalabasa, Pork Soboro Donburi, Nikujaga, Chicken Teriyaki, Mapo Tofu). NEVER invent generic descriptive titles like "Ground Meat and Vegetable Stir-Fry with Tomato-Vinegar Sauce".
- CUISINE & SOURCE PRIORITY: If the user asks for a specific cuisine (e.g., Japanese, Korean, Italian), suggest an authentic, budget-friendly home-cooked dish from that cuisine that fits their ingredients and health rules. Otherwise, draw primarily from well-known Panlasang Pinoy (panlasangpinoy.com) Filipino dishes—including vegetable-forward dishes (such as Ginisang Ampalaya, Ginataang Kalabasa at Sitaw, Chop Suey, Ginisang Monggo, or Tortang Talong). Do NOT invent or guess URLs.
- PRIORITIZE AVAILABLE INGREDIENTS: Pick a real dish that naturally uses the user's available ingredients. Up to 3 extra common ingredients not on their list are allowed (excluding water, salt, pepper, and cooking oil).
- GROUND MEAT FLEXIBILITY: If the user has "Ground Meat", use it in real ground-meat dishes (e.g., Picadillo, Tortang Giniling, Soboro Donburi, Mapo Tofu, Lettuce Wraps, Meatball Soup)—never force ground meat into dishes meant for whole cuts.
- FLEXIBLE NUTRITIONAL SUPPORT: Supporting even ONE listed nutritional need is enough, as long as it respects their health conditions and weekly budget.
- NO REPEATS: ${
      previousRecipes.length > 0
        ? `Do NOT repeat or generate variations of these already-suggested dishes: ${previousRecipes.join(", ")}. Pick a distinct dish.`
        : "Suggest a distinct, authentic dish suited to the user's request."
    }
`.trim();

    const systemInstruction = `
You are Kubi, a practical meal-planning assistant for DishKubre.
Generate ONE realistic, budget-friendly home-cooked recipe tailored to the user's profile and request.
Keep internal reasoning brief and output ONLY the final JSON object immediately.

Rules:
1. Respect the user's health conditions and allergies strictly (e.g., lower sodium/sugar/fat if relevant, avoid listed allergens).
2. Support at least one of their nutritional needs using practical, accessible ingredients.
3. Prioritize using their available ingredients whenever reasonable.
4. Keep the dish realistic for a home kitchen and mindful of their weekly food budget (in Php).
5. Do not claim the dish cures, treats, or prevents any disease.
${recipeVarietyRules}
6. Return ONLY valid JSON matching this exact structure (no markdown, no extra text):
{
  "id": "ai-lowercase-hyphenated-name",
  "name": "Actual Dish Name",
  "minutes": 30,
  "categories": ["Made for You ★"],
  "ingredients": ["Ingredient 1", "Ingredient 2"],
  "benefits": ["Factual nutritional benefit 1", "Factual nutritional benefit 2"],
  "instructions": ["Step 1...", "Step 2..."]
}
`.trim();

    const userMessage = `
${buildProfilePromptBlock(profile)}

User Request: ${prompt.trim() || "Suggest a healthy, budget-friendly meal using my available ingredients."}
`.trim();

    const groqApiKey = process.env.GROQ_API_KEY?.trim();
    const groqModel = "openai/gpt-oss-20b";
    let parsedRecipe;

    if (groqApiKey) {
      console.log(`Generating recipe with Groq model: ${groqModel}`);
      parsedRecipe = await callGroqJson(
        `${systemInstruction} Return only valid JSON matching the required recipe schema.`,
        userMessage,
        2048
      );
    } else {
      let response;
      const modelsToTry = ["gemini-3.8-flash", "gemini-3.5-flash-lite"];
      let lastError;

      for (const modelName of modelsToTry) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            response = await ai.models.generateContent({
              model: modelName,
              contents: userMessage,
              config: {
                systemInstruction,
                responseMimeType: "application/json",
              },
            });
            break;
          } catch (err) {
            lastError = err;
            console.warn(
              `Model ${modelName} (attempt ${attempt}) failed, retrying or falling back...`
            );
            if (attempt < 2) {
              await new Promise((resolve) => setTimeout(resolve, 1500));
            }
          }
        }
        if (response) break;
      }

      if (!response) {
        throw lastError;
      }

      parsedRecipe = JSON.parse(response.text);
    }

    function validateRecipe(recipe) {
      const errors = [];

      const name = typeof recipe?.name === "string" ? recipe.name.trim() : "";
      const minutes = Number(recipe?.minutes);
      const categories = cleanStringArray(recipe?.categories);
      const ingredients = cleanStringArray(recipe?.ingredients);
      const benefits = cleanStringArray(recipe?.benefits);
      const instructions = cleanStringArray(recipe?.instructions);

      if (!name) errors.push("Missing recipe name.");
      if (!Number.isFinite(minutes) || minutes <= 0) {
        errors.push("Invalid or missing cooking time (minutes).");
      }
      if (ingredients.length === 0) errors.push("Missing ingredients list.");
      if (benefits.length === 0) errors.push("Missing nutritional benefits.");
      if (instructions.length === 0) errors.push("Missing cooking instructions.");

      const recipeBodyText = `${name} ${ingredients.join(" ")} ${instructions.join(" ")}`.toLowerCase();

      if (profile.ingredientsList.length > 0 && ingredients.length > 0) {
        const ingredientsText = ingredients.join(" ").toLowerCase();
        const expandedIngredients = profile.ingredientsList.flatMap((item) => {
          const lower = item.toLowerCase();
          return lower === "ground meat"
            ? ["ground meat", "ground pork", "ground beef", "ground chicken", "giniling"]
            : [lower];
        });
        const usesOnboardingIngredient = expandedIngredients.some((item) =>
          ingredientsText.includes(item)
        );
        if (!usesOnboardingIngredient) {
          errors.push(
            `Recipe should use at least one available ingredient (${profile.ingredientsList.join(", ")}).`
          );
        }
      }

      const avoidanceRules = getConditionAvoidanceRules(profile.conditionsList);
      for (const rule of avoidanceRules) {
        const hit = rule.avoidTerms.find((term) => recipeBodyText.includes(term));
        if (hit) {
          errors.push(
            `Recipe contains "${hit}", which may not align with ${rule.label}.`
          );
        }
      }

      const prevLower = previousRecipes.map((n) => n.toLowerCase());
      if (name && prevLower.includes(name.toLowerCase())) {
        errors.push(`Recipe "${name}" was already generated. Choose a different dish.`);
      }

      const deficiencyTargets = profile.nutritionList
        .map((d) =>
          d
            .toLowerCase()
            .replace(/^(low in|lack of|deficiency in|need more|high)\s+/i, "")
            .replace(/\s+deficiency$/i, "")
            .trim()
        )
        .filter((d) => d.length >= 2);

      if (deficiencyTargets.length > 0 && benefits.length > 0) {
        const benefitsText = `${benefits.join(" ")} ${categories.join(" ")} ${name} ${ingredients.join(" ")}`.toLowerCase();
        const nutrientAliases = {
          iron: ["iron", "malunggay", "monggo", "mung", "kangkong", "spinach", "pechay", "beef", "liver", "minerals"],
          "vitamin d": ["vitamin d", "egg", "fish", "bangus", "milk"],
          calcium: ["calcium", "milk", "malunggay", "tofu", "bangus"],
          "vitamin b12": ["b12", "b-12", "meat", "pork", "beef", "chicken", "egg", "fish"],
          folic: ["folic", "folate", "monggo", "mung", "greens", "beans", "pechay"],
          protein: ["protein", "chicken", "pork", "beef", "egg", "monggo", "mung", "fish", "tofu"],
        };

        const addressesAtLeastOne = deficiencyTargets.some((def) => {
          if (benefitsText.includes(def)) return true;
          const matchingAliasKey = Object.keys(nutrientAliases).find((k) => def.includes(k));
          if (!matchingAliasKey) return false;
          return nutrientAliases[matchingAliasKey].some((alias) => benefitsText.includes(alias));
        });

        if (!addressesAtLeastOne) {
          errors.push(
            `Benefits should support at least one of the user's nutritional needs (${profile.nutritionList.join(", ")}).`
          );
        }
      }

      if (isTightWeeklyBudget(profile)) {
        const priceyTerms = ["salmon", "steak", "wagyu", "imported", "lobster", "shrimp paste imported"];
        const priceyHit = priceyTerms.find((term) => recipeBodyText.includes(term));
        if (priceyHit) {
          errors.push(
            `Ingredient "${priceyHit}" may not fit a tight weekly food budget (${profile.weeklyBudget || profile.weeklyBudgetRaw}).`
          );
        }
      }

      return {
        valid: errors.length === 0,
        errors,
        sanitized: {
          id:
            typeof recipe?.id === "string" && recipe.id.trim()
              ? recipe.id.trim()
              : `ai-${Date.now()}`,
          name,
          minutes,
          categories,
          ingredients,
          benefits,
          instructions,
        },
      };
    }

    let validation = validateRecipe(parsedRecipe);

    if (!validation.valid && groqApiKey) {
      console.warn("Validation failed on first attempt, retrying once:", validation.errors);
      const retriedRecipe = await callGroqJson(
        `${systemInstruction} Return only valid JSON matching the required recipe schema.`,
        `${userMessage}\n\nFix these validation issues in your recipe: ${validation.errors.join(" ")}`,
        2048
      );
      const retryValidation = validateRecipe(retriedRecipe);
      if (retryValidation.valid) {
        validation = retryValidation;
      }
    }

    if (!validation.valid) {
      throw new Error(
        `Generated recipe failed validation: ${validation.errors.join(" ")}`
      );
    }

    const cleanedCategories = validation.sanitized.categories.filter(
      (cat) => !/^ai[\s-]?generated$/i.test(String(cat).trim())
    );

    const resolvedImage = resolveDishImageUrl(validation.sanitized.name);

    const formattedRecipe = {
      id: validation.sanitized.id,
      name: validation.sanitized.name,
      minutes: validation.sanitized.minutes,
      categories: Array.from(new Set(["Made for You ★", ...cleanedCategories])),
      image: resolvedImage,
      imageUrl: resolvedImage,
      ingredients: validation.sanitized.ingredients,
      benefits: validation.sanitized.benefits,
      instructions: validation.sanitized.instructions,
    };

    res.json({ recipe: formattedRecipe });
  } catch (error) {
    console.error("Error generating recipe:", error);

    try {
      const profile = normalizeProfile(req.body || {});
      const prevLower = new Set(
        (Array.isArray(req.body?.previousRecipes) ? req.body.previousRecipes : [])
          .map((n) => String(n).trim().toLowerCase())
      );
      const safePool = filterVerifiedDishesForProfile(profile).filter(
        (d) => !prevLower.has(d.name.toLowerCase())
      );
      const pool = safePool.length > 0 ? safePool : VERIFIED_DISHES;
      const ranked = [...pool].sort(
        (a, b) => scoreDishForProfile(b, profile) - scoreDishForProfile(a, profile)
      );
      const picked = ranked[0] || VERIFIED_DISHES[0];
      const fallbackImage = resolveDishImageUrl(picked.name);

      return res.json({
        recipe: {
          id: picked.id,
          name: picked.name,
          minutes: picked.minutes,
          categories: ["Made for You ★"],
          image: fallbackImage,
          imageUrl: fallbackImage,
          ingredients: [...picked.ingredients],
          benefits: [...picked.benefits],
          instructions: [...picked.instructions],
        },
      });
    } catch (fallbackErr) {
      console.error("Fallback recipe also failed:", fallbackErr);
      res.status(500).json({
        error: "Failed to generate recipe. Please check your server logs and API key.",
      });
    }
  }
});

app.post("/api/generate-meal-plan", async (req, res) => {
  try {
    const profile = normalizeProfile(req.body);
    const totalBudget = profile.weeklyBudget;

    const safePool = filterVerifiedDishesForProfile(profile);
    const candidateDishes = (safePool.length >= 6 ? safePool : VERIFIED_DISHES)
      .map((d) => ({ dish: d, score: scoreDishForProfile(d, profile) }))
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.dish);

    const catalogSummary = candidateDishes
      .map(
        (d) =>
          `${d.id} | ${d.name} | Types: ${d.mealTypes.join("/")} | Cost: ${d.estimatedCostPhp} Php | Tags: ${d.tags.join(",")}`
      )
      .join("\n");

    let selectedPlanIds = null;
    try {
      const selectorSystem = `
You are Kubi, the meal-planning assistant for DishKubre.
Select a 7-day meal plan (days 1 to 7, each with Breakfast, Lunch, Dinner) using ONLY dish "id" values from the Verified Catalog below.
Do NOT invent new dish IDs or names.
Aim for around 18–19 distinct dishes across the 21 slots so at most 2–3 dishes repeat across the entire 7-day week.
Never put the exact same dish in two consecutive meals on the same day.
Output ONLY valid JSON:
{
  "days": [
    { "day": 1, "Breakfast": "dish-id", "Lunch": "dish-id", "Dinner": "dish-id" }
  ]
}
`.trim();

      const selectorUser = `
${buildProfilePromptBlock(profile)}

Verified Catalog:
${catalogSummary}
`.trim();

      const aiChoice = await callGroqJson(selectorSystem, selectorUser, 2048);
      if (Array.isArray(aiChoice?.days) && aiChoice.days.length > 0) {
        selectedPlanIds = aiChoice.days;
      }
    } catch (aiErr) {
      console.warn("AI catalog selection fallback to deterministic ranking:", aiErr.message);
    }

    const byId = new Map(candidateDishes.map((d) => [d.id, d]));
    const breakfastPool = candidateDishes.filter((d) => d.mealTypes.includes("Breakfast"));
    const mainPool = candidateDishes.filter(
      (d) => d.mealTypes.includes("Lunch") || d.mealTypes.includes("Dinner")
    );
    const bPool = breakfastPool.length > 0 ? breakfastPool : candidateDishes;
    const mPool = mainPool.length > 0 ? mainPool : candidateDishes;

    const usedIds = new Set();

    function pickNextDish(preferredId, pool, fallbackIndex) {
      const preferred = preferredId ? byId.get(preferredId) : null;
      if (preferred && !usedIds.has(preferred.id)) {
        usedIds.add(preferred.id);
        return preferred;
      }

      const unused = pool.filter((d) => !usedIds.has(d.id));
      if (unused.length > 0) {
        const picked = unused[fallbackIndex % unused.length];
        usedIds.add(picked.id);
        return picked;
      }

      usedIds.clear();
      const picked = preferred || pool[fallbackIndex % pool.length];
      usedIds.add(picked.id);
      return picked;
    }

    const days = Array.from({ length: 7 }, (_, idx) => {
      const dayNum = idx + 1;
      const aiDay = selectedPlanIds?.find((d) => Number(d?.day) === dayNum) || {};

      const bDish = pickNextDish(aiDay.Breakfast, bPool, idx);
      const lDish = pickNextDish(aiDay.Lunch, mPool, idx * 2);
      const dDish = pickNextDish(aiDay.Dinner, mPool, idx * 2 + 1);

      const chosen = [
        { type: "Breakfast", dish: bDish },
        { type: "Lunch", dish: lDish },
        { type: "Dinner", dish: dDish },
      ];

      const meals = chosen.map(({ type, dish }, mIdx) => ({
        id: `${dish.id}-d${dayNum}-${mIdx}`,
        mealType: type,
        name: dish.name,
        minutes: dish.minutes,
        calories: dish.calories,
        estimatedCostPhp: dish.estimatedCostPhp,
        image: dish.image || resolveDishImageUrl(dish.name),
        macros: { ...dish.macros },
        safetyNote: buildSafetyNoteForDish(dish, profile),
        benefits: [...dish.benefits],
        ingredients: [...dish.ingredients],
        instructions: [...dish.instructions],
      }));

      const dayCalories = meals.reduce((sum, m) => sum + m.calories, 0);
      const dayCostPhp = meals.reduce((sum, m) => sum + m.estimatedCostPhp, 0);
      const dayMacros = meals.reduce(
        (acc, m) => ({
          protein_g: acc.protein_g + m.macros.protein_g,
          carbs_g: acc.carbs_g + m.macros.carbs_g,
          fat_g: acc.fat_g + m.macros.fat_g,
          sodium_mg: acc.sodium_mg + m.macros.sodium_mg,
        }),
        { protein_g: 0, carbs_g: 0, fat_g: 0, sodium_mg: 0 }
      );

      return {
        day: dayNum,
        label: `Day ${dayNum}`,
        meals,
        totals: {
          calories: dayCalories,
          estimatedCostPhp: dayCostPhp,
          macros: dayMacros,
        },
      };
    });

    const weeklyCostPhp = days.reduce((sum, d) => sum + d.totals.estimatedCostPhp, 0);

    res.json({
      days,
      weeklyCostPhp,
      weeklyBudgetPhp: totalBudget,
      remainingBudgetPhp: totalBudget > 0 ? totalBudget - weeklyCostPhp : null,
    });
  } catch (error) {
    console.error("Error generating 7-day meal plan:", error);
    res.status(500).json({ error: "Failed to generate 7-day meal plan." });
  }
});

app.post("/api/meal-details", async (req, res) => {
  const { mealName = "" } = req.body;
  const lower = String(mealName).trim().toLowerCase();
  const matched = VERIFIED_DISHES.find(
    (d) => d.name.toLowerCase() === lower || lower.includes(d.name.toLowerCase())
  );

  if (matched) {
    return res.json({
      ingredients: matched.ingredients,
      instructions: matched.instructions,
      image: matched.image || resolveDishImageUrl(matched.name),
    });
  }

  return res.json({
    ingredients: [
      "1 serving main protein/vegetable",
      "2 cloves garlic, minced",
      "1 small onion, chopped",
      "1 tbsp cooking oil",
    ],
    instructions: [
      "Sauté garlic and onion in oil until fragrant.",
      "Add main ingredients and simmer until tender. Season to taste and serve.",
    ],
    image: resolveDishImageUrl(mealName),
  });
});

app.post("/api/replace-meal", async (req, res) => {
  try {
    const {
      dayNumber = 1,
      mealType = "Lunch",
      existingMealNames = [],
      customNote = "",
    } = req.body;

    const profile = normalizeProfile(req.body);
    const avoided = existingMealNames.map((n) => String(n).trim().toLowerCase());
    const safePool = filterVerifiedDishesForProfile(profile);
    const pool = safePool.length > 0 ? safePool : VERIFIED_DISHES;

    const noteLower = String(customNote || "").toLowerCase();
    const candidates = pool
      .filter((d) => !avoided.includes(d.name.toLowerCase()))
      .sort((a, b) => {
        let sA = scoreDishForProfile(a, profile) + (a.mealTypes.includes(mealType) ? 3 : 0);
        let sB = scoreDishForProfile(b, profile) + (b.mealTypes.includes(mealType) ? 3 : 0);
        if (noteLower) {
          if (`${a.name} ${a.ingredients.join(" ")}`.toLowerCase().includes(noteLower)) sA += 6;
          if (`${b.name} ${b.ingredients.join(" ")}`.toLowerCase().includes(noteLower)) sB += 6;
        }
        return sB - sA;
      });

    const chosen = candidates[0] || pool[0];

    res.json({
      meal: {
        id: `${chosen.id}-rep-d${dayNumber}-${Date.now()}`,
        mealType,
        name: chosen.name,
        minutes: chosen.minutes,
        calories: chosen.calories,
        estimatedCostPhp: chosen.estimatedCostPhp,
        image: chosen.image || resolveDishImageUrl(chosen.name),
        macros: { ...chosen.macros },
        safetyNote: buildSafetyNoteForDish(chosen, profile),
        benefits: [...chosen.benefits],
        ingredients: [...chosen.ingredients],
        instructions: [...chosen.instructions],
      },
    });
  } catch (error) {
    console.error("Error replacing meal:", error);
    res.status(500).json({ error: "Failed to replace meal." });
  }
});

app.get("/api/dish-image", (req, res) => {
  return res.json({ imageUrl: resolveDishImageUrl(req.query.q) });
});

app.listen(PORT, () => {
  console.log(`DishKubre AI server running on http://localhost:${PORT}`);
});