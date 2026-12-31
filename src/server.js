#!/usr/bin/env node
// MoneyLover MCP server (unofficial).
// Stdio server for MCP hosts (Claude Desktop, Cursor, Muse, ...).
// It never loads a .env file on its own; credentials come only from the
// MCP host's environment or from an explicit tool argument.
//
// Token cache: ~/.moneylover-mcp/<base64url(email)>.json, directory 0700,
// file 0600, token stored as plaintext JSON. Delete that directory to
// revoke stored sessions.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { MoneyloverClient } from "./moneyloverClient.js";
import { MobileMoneyloverClient } from "./mobileClient.js";

const CACHE_DIR = join(homedir(), ".moneylover-mcp");

function cachePath(email) {
  return join(CACHE_DIR, Buffer.from(email, "utf8").toString("base64url") + ".json");
}

// Mobile and web tokens are separate caches: each backend rejects the
// other's token. The mobile cache matches scripts/refresh_token_revo.py.
function mobileCachePath(email) {
  return join(CACHE_DIR, Buffer.from(email, "utf8").toString("base64url") + ".revo.json");
}

function mobileClientCredentials() {
  const client = process.env.MONEYLOVER_MOBILE_CLIENT;
  const secret = process.env.MONEYLOVER_MOBILE_SECRET;
  return client && secret ? { client, secret } : null;
}

async function readCachedToken(email) {
  try {
    const data = JSON.parse(await fs.readFile(cachePath(email), "utf8"));
    return data.token || null;
  } catch {
    return null;
  }
}

async function writeCachedToken(email, token) {
  await fs.mkdir(CACHE_DIR, { recursive: true, mode: 0o700 });
  await fs.writeFile(cachePath(email), JSON.stringify({ token }), { mode: 0o600 });
}

async function readCachedMobileToken(email) {
  try {
    const data = JSON.parse(await fs.readFile(mobileCachePath(email), "utf8"));
    return data.token || null;
  } catch {
    return null;
  }
}

async function writeCachedMobileTokens(email, tokens) {
  await fs.mkdir(CACHE_DIR, { recursive: true, mode: 0o700 });
  await fs.writeFile(
    mobileCachePath(email),
    JSON.stringify({ token: tokens.token, refreshToken: tokens.refreshToken ?? null }),
    { mode: 0o600 },
  );
}

function envCredentials() {
  const email = process.env.EMAIL;
  const password = process.env.PASSWORD;
  return email && password ? { email, password } : null;
}

async function resolveToken(explicitToken) {
  if (explicitToken) return explicitToken;
  if (process.env.MONEYLOVER_TOKEN) return process.env.MONEYLOVER_TOKEN;
  const creds = envCredentials();
  if (creds) {
    const cached = await readCachedToken(creds.email);
    if (cached) return cached;
    const token = await MoneyloverClient.getToken(creds.email, creds.password);
    await writeCachedToken(creds.email, token);
    return token;
  }
  if (process.env.EMAIL) {
    const cached = await readCachedToken(process.env.EMAIL);
    if (cached) return cached;
  }
  throw new Error("No token available: pass a token argument, set MONEYLOVER_TOKEN, or set EMAIL (+PASSWORD for login/refresh)");
}

// Backend order: mobile (Android/revoapi) first, web as fallback. The
// web backend can be down (HTTP 502) while the mobile backend stays
// up. An explicit token argument keeps the old web behaviour, since a
// caller-supplied token is a web token.
async function runWithClient(explicitToken, fn) {
  if (explicitToken || process.env.MONEYLOVER_TOKEN) throw new Error("This configured integration accepts the cached Android session only");
  const mobile = mobileClientCredentials();
  const creds = envCredentials();
  const email = creds?.email ?? process.env.EMAIL;
  if (!mobile || !email) throw new Error("Android client and account configuration required");
  return runWithMobileClient(mobile, creds, email, fn);
}

async function runWithMobileClient(mobile, creds, email, fn) {
  let token = await readCachedMobileToken(email);
  if (!token) {
    if (!creds) throw new Error("No cached mobile token and no EMAIL/PASSWORD to log in");
    const tokens = await MobileMoneyloverClient.getTokens(
      creds.email, creds.password, mobile.client, mobile.secret,
    );
    await writeCachedMobileTokens(email, tokens);
    token = tokens.token;
  }
  try {
    return await fn(new MobileMoneyloverClient(token, { client: mobile.client }));
  } catch (error) {
    const isExpired = error?.code === 706 || error?.code === 717 ||
      /oauth expire|not authorized|token_device_not_found/i.test(error?.message || "");
    if (isExpired && creds) {
      const tokens = await MobileMoneyloverClient.getTokens(
        creds.email, creds.password, mobile.client, mobile.secret,
      );
      await writeCachedMobileTokens(email, tokens);
      return await fn(new MobileMoneyloverClient(tokens.token, { client: mobile.client }));
    }
    throw error;
  }
}

async function runWithWebClient(explicitToken, fn) {
  let token = await resolveToken(explicitToken);
  try {
    return await fn(new MoneyloverClient(token));
  } catch (error) {
    const isExpired = error?.code === 717 || /token_device_not_found/i.test(error?.message || "");
    const creds = envCredentials();
    if (isExpired && creds) {
      token = await MoneyloverClient.getToken(creds.email, creds.password);
      await writeCachedToken(creds.email, token);
      return await fn(new MoneyloverClient(token));
    }
    throw error;
  }
}

const formatSuccess = (data) => ({
  content: [{ type: "text", text: JSON.stringify(data ?? {}, null, 2) }],
  structuredContent: Array.isArray(data) ? { items: data } : (data ?? {}),
});
const formatError = (error) => ({
  content: [{ type: "text", text: `Error: ${error.message}` }],
  isError: true,
});

const tokenArgument = {
  token: z.string().optional().describe("JWT token returned by login, or derived from environment credentials"),
};

export function createMoneyloverServer() {
  const server = new McpServer({ name: "moneylover-mcp-server", version: "0.1.0" });

  server.registerTool("login", {
    title: "Login",
    description: "Authenticate using Money Lover credentials to retrieve a JWT token (cached locally).",
    inputSchema: {
      email: z.string().min(1),
      password: z.string().min(1),
    },
  }, async ({ email, password }) => {
    try {
      const mobile = mobileClientCredentials();
      if (mobile) {
        const tokens = await MobileMoneyloverClient.getTokens(email, password, mobile.client, mobile.secret);
        await writeCachedMobileTokens(email, tokens);
        return formatSuccess({ ok: true, backend: "mobile", note: "Mobile token cached locally; subsequent calls can omit the token when EMAIL is set." });
      }
      throw new Error("Android OAuth client credentials are required for this integration");
    } catch (error) {
      return formatError(error);
    }
  });

  server.registerTool("get_user_info", {
    title: "Get User Info",
    description: "Retrieve the Money Lover user profile associated with the token.",
    inputSchema: { ...tokenArgument },
  }, async ({ token }) => {
    try {
      return formatSuccess(await runWithClient(token, (c) => c.getUserInfo()));
    } catch (error) {
      return formatError(error);
    }
  });

  server.registerTool("get_wallets", {
    title: "Get Wallets",
    description: "List wallets available to the authenticated user.",
    inputSchema: { ...tokenArgument },
  }, async ({ token }) => {
    try {
      return formatSuccess(await runWithClient(token, (c) => c.getWallets()));
    } catch (error) {
      return formatError(error);
    }
  });

  server.registerTool("get_budgets",{
    title:"Get Budgets",description:"Read existing Money Lover budgets via the authorized mobile backend. No writes.",inputSchema:{},
  },async()=>{try{return formatSuccess(await runWithClient(undefined,c=>c.getBudgets()));}catch(error){return formatError(error);}});

  server.registerTool("get_label_budgets",{
    title:"Get Global Budgets",description:"List budgets scoped to labels / total wallets via authorized Android read endpoint.",inputSchema:{},
  },async()=>{try{return formatSuccess(await runWithClient(undefined,c=>c.getLabelBudgets()));}catch(error){return formatError(error);}});

  const globalBudgetFields={name:z.string(),labelIds:z.array(z.string()).min(1),walletIds:z.array(z.string()),startDate:z.string(),endDate:z.string(),currencyId:z.number().int(),amount:z.string(),repeat:z.boolean(),budgetType:z.number().int().min(1).max(5)};
  server.registerTool("create_label_budget",{
    title:"Create Global Label Budget",description:"Create a real global budget for selected active wallets and global expense labels. Uses the verified next-api budget endpoint, duplicate/overlap check, dry-run by default, and live readback.",
    inputSchema:{...globalBudgetFields,execute:z.boolean().optional().default(false)}
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.manageLabelBudget(payload,"create")));}catch(error){return formatError(error);}});
  server.registerTool("update_label_budget",{
    title:"Update Global Label Budget",description:"Update one existing global budget; requires exact current snapshot and keeps unchanged fields. Dry-run by default.",
    inputSchema:{budgetId:z.string().min(1),expected:z.object(globalBudgetFields),patch:z.object(globalBudgetFields).partial(),execute:z.boolean().optional().default(false)}
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.manageLabelBudget(payload,"update")));}catch(error){return formatError(error);}});
  server.registerTool("batch_update_label_budgets",{
    title:"Batch Update Global Budgets",description:"Update 1–20 explicitly approved budgets with exact prior snapshots, one preflight, sequential writes, overlap protection, and all-wallet balance and budget readback verification. Dry-run by default.",
    inputSchema:{updates:z.array(z.object({budgetId:z.string().min(1),expected:z.object(globalBudgetFields),patch:z.object(globalBudgetFields).partial()})).min(1).max(20),execute:z.boolean().optional().default(false)}
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.batchUpdateLabelBudgets(payload)));}catch(error){return formatError(error);}});
  server.registerTool("delete_label_budget",{
    title:"Delete Global Label Budget",description:"Delete only one explicitly authorized budget, requiring exact current snapshot. Dry-run by default; verifies all other budgets and wallet balances unchanged. Never deletes transactions or categories.",
    inputSchema:{budgetId:z.string().min(1),expected:z.object(globalBudgetFields),execute:z.boolean().optional().default(false)}
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.deleteLabelBudget(payload)));}catch(error){return formatError(error);}});
  server.registerTool("create_budget",{
    title:"Create Budget",description:"Create one approved wallet-specific expense budget via Android budget sync. Dry-run by default; exact duplicate check and read-back required. All-wallet scope not yet verified.",
    inputSchema:{walletId:z.string().min(1),categoryId:z.string().min(1),amount:z.string(),startDate:z.string(),endDate:z.string(),repeat:z.boolean().default(false),execute:z.boolean().optional().default(false)},
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.createBudget(payload)));}catch(error){return formatError(error);}});

  server.registerTool("update_budget",{
    title:"Update Budget",description:"Update one existing wallet-specific budget, retaining the existing gid, wallet/category, other fields, and using version+1. Requires last-read amount and version. Dry-run by default; verify exact result.",
    inputSchema:{budgetId:z.string().min(1),expectedVersion:z.number().int().nonnegative(),expectedAmount:z.string(),revisionSource:z.literal("last_acknowledged").optional(),expectedWalletId:z.string().optional(),expectedCategoryId:z.string().optional(),expectedStartDate:z.string().optional(),expectedEndDate:z.string().optional(),expectedRepeat:z.boolean().optional(),amount:z.string().optional(),startDate:z.string().optional(),endDate:z.string().optional(),repeat:z.boolean().optional(),execute:z.boolean().optional().default(false)},
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.updateBudget(payload)));}catch(error){return formatError(error);}});

  server.registerTool("get_categories", {
    title: "Get Categories",
    description: "List wallet-specific category IDs. Use ensure_transaction_category to validate the active group and its label before a write.",
    inputSchema: { ...tokenArgument, walletId: z.string().min(1) },
  }, async ({ token, walletId }) => {
    try {
      return formatSuccess(await runWithClient(token, (c) => c.getCategories(walletId)));
    } catch (error) {
      return formatError(error);
    }
  });

  server.registerTool("get_transactions", {
    title: "Get Transactions",
    description: "Fetch transactions for a wallet between two dates (YYYY-MM-DD).",
    inputSchema: {
      ...tokenArgument,
      walletId: z.string().min(1),
      startDate: z.string().regex(/\d{4}-\d{2}-\d{2}/),
      endDate: z.string().regex(/\d{4}-\d{2}-\d{2}/),
    },
  }, async ({ token, walletId, startDate, endDate }) => {
    try {
      return formatSuccess(await runWithClient(token, (c) => c.getTransactions(walletId, startDate, endDate)));
    } catch (error) {
      return formatError(error);
    }
  });

  const newCategorySpec=z.object({icon:z.string().min(1),walletIds:z.array(z.string().min(1)).min(1),parentLabelId:z.string().optional()});
  const transactionCategoryFields={walletId:z.string().min(1),categoryId:z.string().min(1).optional(),categoryName:z.string().min(1).optional(),type:z.union([z.literal(1),z.literal(2)]).optional(),newCategory:newCategorySpec.optional()};
  server.registerTool("ensure_transaction_category",{
    title:"Resolve or create a verified transaction category",
    description:"Resolve the exact existing wallet category and its global label. If missing, supply categoryName, type and explicit newCategory scope/icon to plan creation; execute=true creates and reads back both layers. No invented IDs or silent fallback. Conflicting existing groups must be repaired instead of duplicated.",
    inputSchema:{...transactionCategoryFields,execute:z.boolean().optional().default(false)}
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.ensureTransactionCategory(payload)));}catch(error){return formatError(error);}});
  server.registerTool("add_transaction", {
    title: "Add Transaction",
    description: "Record a transaction only against a freshly verified wallet category and matching global label. Supply categoryId from get_categories, or categoryName and type. If the group does not exist, provide explicitly approved newCategory icon and wallet scope; both category and label must be created and verified before this transaction is pushed. Never guesses or falls back to a generic category.",
    inputSchema: {
      ...tokenArgument,...transactionCategoryFields,
      amount: z.union([z.string(), z.number()]).describe("Transaction amount"),
      note: z.string().optional().describe("Optional transaction note"),
      date: z.string().regex(/\d{4}-\d{2}-\d{2}/).describe("Display date in YYYY-MM-DD format"),
      with: z.array(z.string()).optional().describe("Optional array of related parties"),
    },
  }, async ({ token, ...payload }) => {
    try {return formatSuccess(await runWithClient(token,c=>c.addTransaction(payload)));}
    catch(error){return formatError(error);}
  });

  server.registerTool("update_transaction", {
    title: "Update Transaction",
    description: "Correct an existing ordinary income/expense by its transaction and wallet IDs. Omitted fields stay unchanged, linked debts/transfers and unsupported full-row fields are refused. Defaults to dry-run. Set execute=true only for a real user-authorized correction. The original ID is preserved and the full row is read back; uncertain results must not be retried blindly.",
    inputSchema: {
      walletId: z.string().min(1),
      transactionId: z.string().min(1),
      categoryId: z.string().min(1).optional(),
      amount: z.union([z.string(), z.number()]).optional(),
      note: z.string().min(1).optional(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      excludeReport: z.boolean().optional(),
      expected: z.object({amount:z.string(),date:z.string(),categoryId:z.string(),note:z.string(),excludeReport:z.boolean().optional()}).optional(),
      execute: z.boolean().optional().default(false),
    },
  }, async (payload) => {
    try {
      return formatSuccess(await runWithClient(undefined, (c) => c.updateTransaction(payload)));
    } catch (error) { return formatError(error); }
  });

  server.registerTool("reconcile_snapshot", {
    title:"Reconcile a wallet opening snapshot",
    description:"Replace one excluded opening balance with verified historical bank-statement entries, preserving the confirmed final wallet balance. Requires an exact current wallet ID list, original snapshot, and all real entries. Dry-run by default; explicit user approval is needed before execute=true. No blind retry.",
    inputSchema:{
      walletId:z.string().min(1),openingId:z.string().min(1),expectedIds:z.array(z.string()).min(1),
      expectedOpeningAmount:z.string(),expectedOpeningNote:z.string(),
      openingDate:z.string(),openingAmount:z.string(),openingNote:z.string(),
      expectedFinalBalance:z.string(),
      entries:z.array(z.object({date:z.string(),categoryId:z.string(),type:z.union([z.literal(1),z.literal(2)]),amount:z.string(),note:z.string(),excludeReport:z.boolean()})).min(1).max(40),
      execute:z.boolean().optional().default(false),
    },
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.reconcileSnapshot(payload)));}catch(error){return formatError(error);}});

  server.registerTool("reconcile_transfer_snapshot",{
    title:"Reconcile existing cash transfer and destination opening snapshot",
    description:"Recategorize an existing verified excluded outgoing transfer and split a confirmed destination opening snapshot into its actual initial balance and one matching excluded incoming transaction. Both wallet balances must stay unchanged. No native linkage is fabricated. Defaults to dry-run; run only for user-approved real transfers.",
    inputSchema:{
      sourceWalletId:z.string(),sourceTransactionId:z.string(),expectedSourceNote:z.string(),expectedSourceBalance:z.string(),
      walletId:z.string(),openingId:z.string(),expectedIds:z.array(z.string()),expectedOpeningAmount:z.string(),expectedOpeningNote:z.string(),
      openingDate:z.string(),openingAmount:z.string(),openingNote:z.string(),expectedFinalBalance:z.string(),
      transferAmount:z.string(),transferDate:z.string(),incomingNote:z.string(),execute:z.boolean().optional().default(false),
    },
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.reconcileTransferSnapshot(payload)));}catch(error){return formatError(error);}});

  server.registerTool("set_wallet_exclude_total", {
    title:"Set wallet exclusion from total balance",
    description:"Set only whether a named wallet is included in total balance, preserving its balance, ID, currency, wallet type, savings metadata and other settings. Defaults to dry-run. User must authorize before execute=true.",
    inputSchema:{walletId:z.string(),walletName:z.string(),expectedBalance:z.string(),excludeTotal:z.boolean(),execute:z.boolean().optional().default(false)},
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.setWalletExcludeTotal(payload)));}catch(error){return formatError(error);}});

  server.registerTool("get_category_catalog",{
    title:"List global category groups, their wallet scopes, parents and verified icon codes",
    description:"Read the Android wallet-category and label layers; includes income/expense groups, nested groups, wallet-specific instances, and existing icon codes.",
    inputSchema:{},
  },async()=>{try{return formatSuccess(await runWithClient(undefined,c=>c.getCategoryCatalog()));}catch(error){return formatError(error);}});

  server.registerTool("create_category",{
    title:"Create a custom category with specified scope",
    description:"Create one custom category across explicit active normal wallet IDs and its global label. Uses an existing verified icon code; optional parent label ID must exist in all requested wallets. Checks duplicates across the entire account. Dry-run by default; create only on specific user authorization.",
    inputSchema:{name:z.string().min(1),type:z.union([z.literal(1),z.literal(2)]),icon:z.string().min(1),walletIds:z.array(z.string()).min(1),parentLabelId:z.string().optional(),execute:z.boolean().optional().default(false)},
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.manageCategory(payload,"create")));}catch(error){return formatError(error);}});

  server.registerTool("update_category",{
    title:"Rename or change icon of a custom group",
    description:"Edit one exact label ID and all associated wallet-specific category rows. Preserves IDs, type, parent, scope and transaction associations. System-defined groups or unsupported fields are refused. Dry-run by default; explicit user approval required before execute=true.",
    inputSchema:{labelId:z.string().min(1),expectedName:z.string(),expectedIcon:z.string(),name:z.string().optional(),icon:z.string().optional(),execute:z.boolean().optional().default(false)},
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.manageCategory(payload,"edit")));}catch(error){return formatError(error);}});

  server.registerTool("batch_retag_transactions",{
    title:"Batch reclassify existing transactions",
    description:"Change category and optionally note for user-authorized ordinary transactions, preserving amount, date, ID, other fields and all wallet balances. Requires exact current snapshots and wallet-specific target category IDs. Dry-run by default. Excluded transactions require separate reconciliation. Verify all rows and never retry uncertain writes.",
    inputSchema:{updates:z.array(z.object({walletId:z.string(),transactionId:z.string(),expectedAmount:z.string(),expectedDate:z.string(),expectedNote:z.string(),expectedCategoryId:z.string(),categoryId:z.string(),note:z.string().min(1).optional()})).min(1).max(60),execute:z.boolean().optional().default(false)},
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.batchRetag(payload)));}catch(error){return formatError(error);}});

  server.registerTool("delete_empty_category",{
    title:"Delete Empty Custom Category",description:"Remove an explicitly authorized exact custom label and its wallet category rows ONLY if no transactions, child categories or budget references remain. Dry-run default; verify all other categories, transactions and balances unchanged.",
    inputSchema:{labelId:z.string().min(1),expectedName:z.string().min(1),expectedCategoryIds:z.array(z.string()).min(1),expectedRowName:z.string().min(1).optional(),execute:z.boolean().optional().default(false)}
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.deleteEmptyCategory(payload)));}catch(error){return formatError(error);}});

  server.registerTool("remove_duplicate_category_label",{
    title:"Remove a redundant category label only",
    description:"Repair two custom labels with identical unused wallet category IDs, name, icon, scope and type. The keep label must match all category parent links; the duplicate cannot have children or any linked transactions. Does not delete category rows. Dry-run by default; authorized cleanup only.",
    inputSchema:{keepLabelId:z.string(),duplicateLabelId:z.string(),execute:z.boolean().optional().default(false)},
  },async(payload)=>{try{return formatSuccess(await runWithClient(undefined,c=>c.removeDuplicateCategoryLabel(payload)));}catch(error){return formatError(error);}});

  server.registerTool("delete_transaction", {
    title: "Delete Transaction",
    description: "Delete a transaction by id (mobile backend sync push with delete flag, verified on read-back).",
    inputSchema: { ...tokenArgument, transactionId: z.string().min(1) },
  }, async ({ token, transactionId }) => {
    try {
      return formatSuccess(await runWithClient(token, (c) => {
        if (typeof c.deleteTransaction !== "function") {
          throw new Error("delete_transaction needs the mobile backend: set MONEYLOVER_MOBILE_CLIENT/SECRET and EMAIL");
        }
        return c.deleteTransaction(transactionId);
      }));
    } catch (error) {
      return formatError(error);
    }
  });

  return server;
}

export async function startMoneyloverServer() {
  const server = createMoneyloverServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await startMoneyloverServer();
}
