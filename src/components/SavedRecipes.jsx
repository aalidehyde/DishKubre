import "./SavedRecipes.css";
import recipes from "../data/recipes";
import BottomNavigation from "./BottomNavigation";

const DEFAULT_DISH_IMAGE = "/images/dishes/default-dish.jpg";

function slugifyDishName(name = "") {
  return String(name)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function getSavedRecipeImage(recipe) {
  if (recipe?.image) return recipe.image;
  if (recipe?.imageUrl) return recipe.imageUrl;

  if (recipe?.id) {
    const matchedById = recipes.find((r) => r.id === recipe.id);
    if (matchedById?.image) return matchedById.image;
  }

  const lowerName = String(recipe?.name || "").trim().toLowerCase();
  if (lowerName) {
    const matchedByName = recipes.find(
      (r) =>
        r.name.toLowerCase() === lowerName ||
        r.name.toLowerCase().includes(lowerName) ||
        lowerName.includes(r.name.toLowerCase())
    );
    if (matchedByName?.image) return matchedByName.image;

    const slug = slugifyDishName(lowerName);
    if (slug) return `/images/dishes/${slug}.jpg`;
  }

  return DEFAULT_DISH_IMAGE;
}

function SavedRecipes({
  savedRecipes = [],
  onSelectRecipe,
  onNavigate,
}) {
  return (
    <div className="saved-recipes-page">
      <div className="saved-header">
        <div>
          <p className="saved-eyebrow">YOUR COLLECTION</p>
          <h1>Saved Recipes</h1>
        </div>
        <span className="saved-count-badge">
          {savedRecipes.length} {savedRecipes.length === 1 ? "dish" : "dishes"}
        </span>
      </div>

      {savedRecipes.length === 0 ? (
        <div className="saved-empty-state">
          <img
            src="/images/kubi.png"
            alt="Kubi"
            className="saved-empty-kubi"
          />
          <h2>No saved recipes yet</h2>
          <p>
            Tap the heart icon on any dish card or recipe details screen to save
            your favorite meals for quick cooking later.
          </p>
          <button
            type="button"
            className="saved-browse-button"
            onClick={() => onNavigate?.("home")}
          >
            Explore Recipes →
          </button>
        </div>
      ) : (
        <div className="saved-recipes-grid">
          {savedRecipes.map((recipe) => {
            const resolvedImage = getSavedRecipeImage(recipe);

            return (
              <article
                key={recipe.id}
                className="saved-recipe-card"
                onClick={() =>
                  onSelectRecipe?.({
                    ...recipe,
                    image: resolvedImage,
                  })
                }
              >
                <div className="saved-card-image-wrap">
                  <img
                    src={resolvedImage}
                    alt={recipe.name}
                    className="saved-card-image"
                    onError={(e) => {
                      const fallbackUrl = `${window.location.origin}${DEFAULT_DISH_IMAGE}`;
                      if (e.currentTarget.src !== fallbackUrl) {
                        e.currentTarget.src = DEFAULT_DISH_IMAGE;
                      }
                    }}
                  />
                </div>

                <div className="saved-card-body">
                  <div className="saved-card-top">
                    <h3>{recipe.name}</h3>
                    {recipe.minutes && (
                      <span className="saved-card-time">
                        {recipe.minutes} mins
                      </span>
                    )}
                  </div>

                  {Array.isArray(recipe.benefits) && recipe.benefits.length > 0 && (
                    <div className="saved-card-benefits">
                      {recipe.benefits.slice(0, 2).map((benefit) => (
                        <span className="saved-benefit-chip" key={benefit}>
                          {benefit}
                        </span>
                      ))}
                    </div>
                  )}

                  {Array.isArray(recipe.ingredients) &&
                    recipe.ingredients.length > 0 && (
                      <p className="saved-card-ingredients">
                        <strong>Ingredients:</strong>{" "}
                        {recipe.ingredients.slice(0, 5).join(", ")}
                      </p>
                    )}

                  <span className="saved-card-link">
                    Open Recipe →
                  </span>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <BottomNavigation
        currentPage="saved"
        onNavigate={onNavigate}
      />
    </div>
  );
}

export default SavedRecipes;