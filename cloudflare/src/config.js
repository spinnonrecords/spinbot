// SpinBot settings. Edit, then redeploy with: npx wrangler deploy

export const SETTINGS = {
  // Filters, case-insensitive, matched against title, artist/vendor and tags.
  keywords: [],               // empty = everything that isn't excluded
  exclude: ["gift card"],
  maxPrice: null,             // e.g. 60 to skip pricier items
  alertNewProducts: true,     // a new product appears in a store
  alertRestocks: true,        // a sold-out product (or one size/color) becomes available
  // How many stores to check per scheduled run. The cron runs every minute and
  // rotates through the stores, so 1 = each of 4 stores checked every 4 minutes.
  storesPerRun: 1,
};

// Per-store options (all optional): keywords, exclude, maxPrice,
// watch: ["https://store.com/products/some-lp"]  -> always alert, ignoring filters
export const STORES = [
  { name: "Third Man Records", url: "https://thirdmanrecords.com" },
  { name: "Blood Records", url: "https://blood-records.co.uk" },
  { name: "Olivia Rodrigo Store", url: "https://store.oliviarodrigo.com" },
  { name: "ALC Records", url: "https://alcrecords.com" },
];
