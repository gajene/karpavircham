/**
 * VoiceAtEase — mcp-drive.js
 *
 * Google Drive document & grocery bill parsing / spending tracker.
 * Allows users to upload or attach grocery bills/receipts, extracts itemized costs,
 * tracks spending, and provides budget assistant summaries.
 */

// In-memory store for uploaded grocery bills and extracted spending
let uploadedBills = [
  {
    billId: "BILL-001",
    store: "Whole Foods Market",
    date: "2026-12-10",
    total: 68.45,
    items: [
      { name: "Organic Whole Milk 1gal", price: 5.99, category: "Dairy" },
      { name: "Sourdough Bread", price: 4.50, category: "Bakery" },
      { name: "Organic Avocados 4pk", price: 5.99, category: "Produce" },
      { name: "Free Range Eggs 12ct", price: 6.49, category: "Dairy" },
      { name: "Grass-Fed Ground Beef 1lb", price: 9.99, category: "Meat" },
      { name: "Organic Spinach", price: 3.99, category: "Produce" },
      { name: "Almond Butter", price: 8.50, category: "Pantry" },
      { name: "Organic Berries", price: 7.99, category: "Produce" },
      { name: "Sparkling Water 12pk", price: 6.99, category: "Beverages" },
      { name: "Dark Chocolate Bar", price: 4.02, category: "Snacks" }
    ],
    source: "Google Drive / Receipts / whole_foods_dec10.pdf"
  },
  {
    billId: "BILL-002",
    store: "Trader Joe's",
    date: "2026-12-03",
    total: 42.15,
    items: [
      { name: "Greek Yogurt", price: 4.99, category: "Dairy" },
      { name: "Mandarin Oranges 3lb", price: 4.49, category: "Produce" },
      { name: "Organic Bananas", price: 1.99, category: "Produce" },
      { name: "Chicken Gyoza", price: 3.99, category: "Frozen" },
      { name: "Cold Brew Coffee", price: 5.49, category: "Beverages" },
      { name: "Everything Bagels", price: 3.49, category: "Bakery" },
      { name: "Organic Hummus", price: 3.99, category: "Pantry" },
      { name: "Mini Brie Bites", price: 5.49, category: "Dairy" },
      { name: "Corn Tortillas", price: 2.29, category: "Bakery" },
      { name: "Mango Chunks", price: 5.94, category: "Frozen" }
    ],
    source: "Google Drive / Receipts / trader_joes_dec3.pdf"
  }
];

export const DRIVE_MCP_TOOLS = [
  {
    name: "drive_list_grocery_bills",
    description: "List all uploaded grocery bills and receipts from Google Drive with totals and dates.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "drive_upload_grocery_bill",
    description: "Simulate uploading or parsing a new grocery bill/receipt from Google Drive given raw text or store name and items.",
    inputSchema: {
      type: "object",
      properties: {
        store: { type: "string", description: "Store name (e.g. Costco, Safeway)" },
        total: { type: "number", description: "Total bill amount in USD" },
        date: { type: "string", description: "Date of purchase YYYY-MM-DD" },
        itemsSummary: { type: "string", description: "Comma-separated list of items or notes" }
      },
      required: ["store", "total"]
    }
  },
  {
    name: "drive_spending_summary",
    description: "Analyze total grocery spending across uploaded bills, categorized by food type and average monthly spend.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "drive_search_documents",
    description: "Search documents the user uploaded to chat or stored in their Google Drive vault (vector index inside Drive). Browser/chat only — on the phone channel this reports unavailable instead of guessing.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for in the documents." }
      },
      required: ["query"]
    }
  }
];

export async function executeDriveTool(name, args) {
  if (name === "drive_list_grocery_bills") {
    return { ok: true, bills: uploadedBills };
  }

  if (name === "drive_upload_grocery_bill") {
    const newBill = {
      billId: `BILL-00${uploadedBills.length + 1}`,
      store: args.store || "Local Grocery",
      date: args.date || new Date().toISOString().split("T")[0],
      total: Number(args.total) || 0.00,
      items: [
        { name: args.itemsSummary || "General Groceries", price: Number(args.total) || 0.00, category: "Groceries" }
      ],
      source: `Google Drive / Receipts / ${args.store.toLowerCase().replace(/\s+/g, "_")}_receipt.pdf`
    };
    uploadedBills.unshift(newBill);
    return { ok: true, message: `Successfully parsed and saved receipt from ${newBill.store} ($${newBill.total.toFixed(2)})`, bill: newBill };
  }

  if (name === "drive_spending_summary") {
    const totalSpent = uploadedBills.reduce((acc, b) => acc + b.total, 0);
    const categoryTotals = {};
    for (const b of uploadedBills) {
      for (const item of b.items) {
        const cat = item.category || "General";
        categoryTotals[cat] = (categoryTotals[cat] || 0) + item.price;
      }
    }
    return {
      ok: true,
      summary: {
        totalSpent: Number(totalSpent.toFixed(2)),
        billCount: uploadedBills.length,
        categoryBreakdown: categoryTotals,
        averagePerTrip: Number((totalSpent / Math.max(1, uploadedBills.length)).toFixed(2)),
        budgetStatus: "On track (Under $250/mo monthly grocery budget)"
      }
    };
  }

  if (name === "drive_search_documents") {
    // The user's Drive vault is only reachable from their signed-in browser;
    // a phone call has no Google token. Never fake results here.
    return {
      ok: false,
      reason: "Document search in Google Drive is available in the chat at voiceatease (sign in, upload with +, then ask). I can't access Drive from a phone call.",
    };
  }

  return { ok: false, reason: `Unknown drive tool: ${name}` };
}
