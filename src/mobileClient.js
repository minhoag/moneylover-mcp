// MoneyLover mobile (Android/revoapi) backend client.
//
// The web backend (web.moneylover.me/api) can be down (HTTP 502 from
// Cloudflare) while the mobile backend used by the Android/iOS apps
// (revoapi.moneylover.me) stays up, so this is the primary backend and
// the web client is the fallback. The mobile backend is sync-based:
// there is no /wallet/list or /transaction/list; reads pull the full
// account/category/transaction lists and filter locally, writes push
// short-form transaction objects. Wallet balances are not stored on
// accounts; they are computed from non-deleted transactions
// (category type 1 = income, type 2 = expense).
//
// Login mirrors scripts/refresh_token_revo.py: request-token with the
// Android app's OAuth client/secret as HTTP Basic, then token exchange
// with email/password. The client/secret pair is hardcoded in every
// copy of the app and is deliberately NOT stored in this repo; supply
// it via MONEYLOVER_MOBILE_CLIENT / MONEYLOVER_MOBILE_SECRET.
import { randomUUID } from "node:crypto";
import { MoneyloverApiError } from "./moneyloverClient.js";
import { planUpdate, verifyUpdate, exactAmount } from "./updateTransaction.js";
import { planSnapshot, verifySnapshot, planTransferSnapshot, verifyTransferSnapshot } from "./reconcileSnapshot.js";
import { planWalletExclusion, verifyWalletExclusion, walletPublic, includedTotals } from "./walletSettings.js";
import { categoryCatalog, planCreate, planEdit, verifyCategoryRows, verifyCategoryLabel, categoryPlanSummary, planDuplicateLabelRemoval, verifyDuplicateLabelRemoval, findAutoLabel, adoptAutoLabel, planEmptyCategoryRemoval, verifyEmptyCategoryRowsRemoved, verifyEmptyCategoryRemoval, resolveTransactionCategory } from "./categoryManagement.js";
import {planBatchRetag,verifyBatchRetag} from "./batchRetag.js";
import {planBudgetCreate,verifyBudgetCreate,planBudgetUpdate,verifyBudgetUpdate} from "./budgetManagement.js";
import {planGlobalCreate,planGlobalUpdate,verifyGlobalBudget,planGlobalDelete,verifyGlobalDelete} from "./globalBudgetManagement.js";

const OAUTH_URL = "https://oauth.moneylover.me";
const REVO_BASE_URL = "https://revoapi.moneylover.me/api";
const APP_VERSION = "7150"; // versionCode of MoneyLover 8.80.0.178
const REQUEST_TIMEOUT_MS = 60000;

const ensureString = (value, name) => {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value.trim();
};

const ensureDateString = (date) => {
  if (!date) throw new Error("date is required");
  if (date instanceof Date) {
    if (Number.isNaN(date.getTime())) throw new Error("date is invalid");
    return date.toISOString().slice(0, 10);
  }
  const trimmed = String(date).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw new Error("date must be in YYYY-MM-DD format");
  }
  return trimmed;
};

export class MobileMoneyloverClient {
  constructor(token, { client, timeoutMs } = {}) {
    this.token = ensureString(token, "token");
    this.client = ensureString(client, "client");
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : REQUEST_TIMEOUT_MS;
    this._accounts = null;
    this._categories = null;
    this._transactions = null;
  }

  static async getTokens(email, password, client, secret) {
    const basic = Buffer.from(
      `${ensureString(client, "client")}:${ensureString(secret, "secret")}`,
      "utf8",
    ).toString("base64");
    const requestPayload = await MobileMoneyloverClient.#oauthPost(
      "/request-token",
      client,
      `Basic ${basic}`,
      {},
    );
    const requestToken =
      requestPayload?.request_token ?? requestPayload?.data?.request_token;
    if (!requestToken) {
      throw new MoneyloverApiError(
        `request-token failed: ${requestPayload?.code ?? requestPayload?.message ?? "no request_token"}`,
        { code: requestPayload?.code ?? null },
      );
    }
    // The app posts only email/password; adding grant_type makes the
    // server reject the exchange with OauthErrorClientSecretNotValidate.
    const tokenPayload = await MobileMoneyloverClient.#oauthPost(
      "/token",
      client,
      `Bearer ${requestToken}`,
      {
        email: ensureString(email, "email"),
        password: ensureString(password, "password"),
      },
    );
    if (!tokenPayload?.access_token) {
      throw new MoneyloverApiError(
        `token exchange failed: ${tokenPayload?.code ?? tokenPayload?.message ?? "no access_token"}`,
        { code: tokenPayload?.code ?? null },
      );
    }
    return {
      token: tokenPayload.access_token,
      refreshToken: tokenPayload.refresh_token ?? null,
    };
  }

  static async #oauthPost(path, client, authorization, body) {
    const response = await fetch(`${OAUTH_URL}${path}`, {
      method: "POST",
      headers: {
        ...MobileMoneyloverClient.#appHeaders(client),
        Authorization: authorization,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw new MoneyloverApiError(
        `Failed to parse JSON response from ${path}`,
        { code: response.status },
      );
    }
    if (!response.ok) {
      throw new MoneyloverApiError(
        `Mobile login failed: HTTP ${response.status} - ${payload?.code ?? payload?.message ?? path}`,
        { code: response.status, detail: payload },
      );
    }
    return payload;
  }

  static #appHeaders(client, token) {
    // Header values the Android app sends on every request
    // (db/sync/item/j.createRequest in the APK): apiversion 4,
    // platform 1 = Android, appversion = versionCode. The oauth host
    // sits behind Cloudflare bot rules; the app itself is OkHttp.
    const headers = {
      client,
      apiversion: "4",
      dataformat: "json",
      platform: "1",
      appversion: APP_VERSION,
      "User-Agent": "MoneyLover-Personal-Finance-MCP/1.0",
      Accept: "application/json",
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    return headers;
  }

  async #post(path, body = {}) {
    let response;
    try {
      response = await fetch(`${REVO_BASE_URL}${path}`, {
        method: "POST",
        headers: {
          ...MobileMoneyloverClient.#appHeaders(this.client, this.token),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      if (error?.name === "TimeoutError") {
        throw new MoneyloverApiError(
          `Mobile API request timed out after ${this.timeoutMs}ms: POST ${path}`,
          { code: "TIMEOUT" },
        );
      }
      throw error;
    }
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw new MoneyloverApiError(
        `Failed to parse JSON response from ${path}`,
        { code: response.status },
      );
    }
    const errorCode = payload?.error ?? payload?.e ?? 0;
    if (!response.ok || payload?.status === false || (errorCode && errorCode !== 0)) {
      throw new MoneyloverApiError(
        payload?.message || `Mobile API request failed: HTTP ${response.status} - ${path}`,
        { code: errorCode || response.status, detail: payload },
      );
    }
    return payload?.data ?? null;
  }

  // Pulls must be paginated with last_update: 0. An empty-body pull is
  // silently truncated to the oldest ~2825 transactions (verified
  // 2026-12-24: newly pushed transactions were missing from it while
  // present in the paginated pull, so write verification failed even
  // though the push had landed). limit above 300 is rejected as
  // invalid params. The paginated pull returns non-deleted items only.
  async #pullAll(path) {
    const items = [];
    const seen = new Set();
    for (let skip = 0; ; skip += 300) {
      const page = (await this.#post(path, {
        last_update: 0,
        skip,
        limit: 300,
        av: Number(APP_VERSION),
        pl: 1,
      })) ?? [];
      for (const item of page) {
        if (item?._id && seen.has(item._id)) continue;
        if (item?._id) seen.add(item._id);
        items.push(item);
      }
      if (page.length < 300) return items;
    }
  }

  async #pullAccounts() {
    if (!this._accounts) {
      this._accounts = await this.#pullAll("/sync/pull/account");
    }
    return this._accounts;
  }

  async #pullCategories() {
    if (!this._categories) {
      this._categories = await this.#pullAll("/sync/pull/category/v2");
    }
    return this._categories;
  }

  async #pullTransactions() {
    if (!this._transactions) {
      this._transactions = await this.#pullAll("/sync/pull/transaction/v2");
    }
    return this._transactions;
  }

  // The mobile backend has no user-profile endpoint; the account list
  // is the cheapest proof the token works, so report its owner.
  async getUserInfo() {
    const accounts = await this.#pullAccounts();
    const owner = accounts.find((a) => a?.owner)?.owner ?? null;
    return { owner, backend: "mobile", wallets: accounts.filter((a) => !a?.isDelete).length };
  }

  async getWallets() {
    const [accounts, transactions] = await Promise.all([
      this.#pullAccounts(),
      this.#pullTransactions(),
    ]);
    const balances = new Map();
    const pending = new Map();
    for (const t of transactions) {
      if (t?.isDelete) continue;
      const accountId = t?.account?._id;
      if (!accountId) continue;
      // Uncategorized mobile notifications are inbox suggestions, not booked
      // expenses. A categorized manual row may already represent the charge.
      if (!t.category && t.source === "mobile_notification") {
        pending.set(accountId, (pending.get(accountId) ?? 0) + 1);
        continue;
      }
      if (![1,2].includes(Number(t?.category?.type))) {
        throw new MoneyloverApiError("Unclassified ledger transaction; reconcile before calculating wallet balance", {code:"UNCLASSIFIED_TRANSACTION"});
      }
      const signed = Number(t.category.type) === 1 ? Number(t.amount) : -Number(t.amount);
      balances.set(accountId, (balances.get(accountId) ?? 0) + signed);
    }
    return accounts
      .filter((a) => !a?.isDelete)
      .map((a) => ({ ...a, balance: balances.get(a._id) ?? 0, ...(pending.has(a._id)?{pendingNotifications:pending.get(a._id)}:{}) }));
  }

  // Read-only mobile budget sync endpoint documented by moneylover-kit.
  async getBudgets() {
    return (await this.#pullAll("/sync/pull/budget/v2")).filter(b=>!b?.isDelete);
  }

  // Global/label budgets are a distinct resource from per-wallet budgets.
  async getLabelBudgets() { return (await this.#pullAll("/sync/pull/budget-label")).filter(b=>!b?.isDelete); }

  async #writeLabelBudget(method,body,budgetId) {
    const path="https://next-api.moneylover.com/api/v1/budget"+(budgetId?"/"+encodeURIComponent(budgetId):"");
    const response=await fetch(path,{method,redirect:"error",headers:{...MobileMoneyloverClient.#appHeaders(this.client,this.token),appversion:"7158","Content-Type":"application/json"},body:JSON.stringify(body),signal:AbortSignal.timeout(this.timeoutMs)});
    const data=await response.json();
    if(!response.ok||data?.status!==200||!data?.data?.id)throw new MoneyloverApiError("Global budget write not confirmed",{code:data?.error??response.status});
    return data.data.id;
  }
  async manageLabelBudget(input,operation) {
    this._accounts=null;this._categories=null;this._transactions=null;
    const before=await this.getWallets(),catalog=await this.getCategoryCatalog(),rows=await this.getLabelBudgets();
    const plan=operation==="create"?planGlobalCreate(rows,before,catalog,input):planGlobalUpdate(rows,before,catalog,input);
    if(plan.already)return {status:operation==="create"?"already_exists":"already_current",budget:plan.already};
    if(input.execute!==true)return {status:"dry_run",...plan};
    let receiptId,pushFailed=false;
    try{receiptId=await this.#writeLabelBudget(operation==="create"?"POST":"PUT",plan.body,operation==="update"?plan.before.id:undefined);}catch{pushFailed=true;}
    try{
      const verification=verifyGlobalBudget(await this.getLabelBudgets(),plan.expected,operation==="update"?plan.before.id:receiptId);
      this._accounts=null;this._transactions=null;
      const balance=x=>x.map(w=>[w._id,String(w.balance)]).sort();
      const balancesUnchanged=JSON.stringify(balance(before))===JSON.stringify(balance(await this.getWallets()));
      return {status:verification.verified&&balancesUnchanged?(pushFailed?"verified_after_error":"verified"):"uncertain_not_retried",verification,balancesUnchanged};
    }catch{return {status:"uncertain_not_retried",message:"Fresh read-back failed; inspect before considering retry."};}
  }
  async batchUpdateLabelBudgets(params){
    if(!Array.isArray(params.updates)||!params.updates.length||params.updates.length>20||new Set(params.updates.map(u=>u.budgetId)).size!==params.updates.length)throw Error("Provide 1–20 distinct global budget updates");
    this._accounts=null;this._categories=null;this._transactions=null;
    const wallets=await this.getWallets(),catalog=await this.getCategoryCatalog(),rows=await this.getLabelBudgets();
    const plans=params.updates.map(input=>planGlobalUpdate(rows,wallets,catalog,input));
    const expected=plans.map(p=>p.expected??p.already);
    // Compare final intended scopes, not only each initial snapshot.
    for(let i=0;i<expected.length;i++)for(let j=i+1;j<expected.length;j++){
      const a=expected[i],b=expected[j];if(a.startDate<=b.endDate&&a.endDate>=b.startDate&&a.labelIds.some(l=>b.labelIds.includes(l))&&(!a.walletIds.length||!b.walletIds.length||a.walletIds.some(w=>b.walletIds.includes(w))))throw Error("Batch would create overlapping global budgets");
    }
    if(params.execute!==true)return {status:"dry_run",plans};
    let failed=false,attempted=0;
    for(const p of plans){if(p.already)continue;attempted++;try{await this.#writeLabelBudget("PUT",p.body,p.before.id);}catch{failed=true;break;}}
    try{
      const fresh=await this.getLabelBudgets(),results=expected.map(e=>verifyGlobalBudget(fresh,e,e.id));
      this._accounts=null;this._transactions=null;
      const bs=x=>x.map(w=>[w._id,String(w.balance)]).sort(),balancesUnchanged=JSON.stringify(bs(wallets))===JSON.stringify(bs(await this.getWallets()));
      return {status:results.every(r=>r.verified)&&balancesUnchanged?(failed?"verified_after_error":"verified"):"uncertain_not_retried",attempted,results,balancesUnchanged};
    }catch{return {status:"uncertain_not_retried",attempted,message:"Fresh read-back failed; inspect existing budgets before any retry."};}
  }
  async deleteLabelBudget(input){
    this._accounts=null;this._categories=null;this._transactions=null;
    const before=await this.getWallets();
    const plan=planGlobalDelete(await this.getLabelBudgets(),before,await this.getCategoryCatalog(),input);
    if(input.execute!==true)return {status:"dry_run",budget:plan.before};
    let pushFailed=false;
    try{
      const response=await fetch("https://next-api.moneylover.com/api/v1/budget/"+encodeURIComponent(plan.before.id),{method:"DELETE",redirect:"error",headers:{...MobileMoneyloverClient.#appHeaders(this.client,this.token),appversion:"7158","Content-Type":"application/json"},signal:AbortSignal.timeout(this.timeoutMs)});
      const payload=await response.json();
      if(!response.ok||payload?.status!==200||payload?.data?.ok!==true)pushFailed=true;
    }catch{pushFailed=true;}
    try{
      const verification=verifyGlobalDelete(await this.getLabelBudgets(),plan);
      this._accounts=null;this._transactions=null;const bs=x=>x.map(w=>[w._id,String(w.balance)]).sort();
      const balancesUnchanged=JSON.stringify(bs(before))===JSON.stringify(bs(await this.getWallets()));
      return {status:verification.verified&&balancesUnchanged?(pushFailed?"verified_after_error":"verified"):"uncertain_not_retried",verification,balancesUnchanged,deletedBudgetId:plan.before.id};
    }catch{return {status:"uncertain_not_retried",deletedBudgetId:plan.before.id};}
  }
  async createBudget(input) {
    this._accounts=null;this._categories=null;this._transactions=null;
    const before=await this.getWallets();
    const plan=planBudgetCreate(await this.getBudgets(),before,await this.getCategories(input.walletId),input);
    if(plan.existing)return {status:"already_exists",budget:plan.existing};
    if(input.execute!==true)return {status:"dry_run",expected:plan.expected,item:plan.item};
    let pushFailed=false;
    try{await this.#pushTransactions([plan.item],"budget");}catch{pushFailed=true;}
    try{
      const verification=verifyBudgetCreate(await this.getBudgets(),plan.expected);
      this._accounts=null;this._transactions=null;
      const balances=x=>x.map(w=>[w._id,String(w.balance)]).sort();
      const balancesUnchanged=JSON.stringify(balances(before))===JSON.stringify(balances(await this.getWallets()));
      return {status:verification.verified&&balancesUnchanged?(pushFailed?"verified_after_error":"verified"):"uncertain_not_retried",expected:plan.expected,verification,balancesUnchanged,...(verification.verified&&!pushFailed?{knownLastPushedRevision:0}:{})};
    }catch{return {status:"uncertain_not_retried",expected:plan.expected,message:"Fresh verification failed; inspect budget IDs before retry."};}
  }

  async updateBudget(input) {
    this._accounts=null;this._categories=null;this._transactions=null;
    const before=await this.getWallets(),budgets=await this.getBudgets();
    const selected=budgets.find(b=>(b._id??b.id??b.gid)===input.budgetId&&!b.isDelete);
    if(!selected)throw Error("Budget not found");
    const wallet=selected.account??selected.wallet??selected.accountId??selected.walletId??selected.ac;
    const walletId=typeof wallet==="string"?wallet:wallet?._id??wallet?.id??wallet?.gid;
    if(!walletId)throw Error("Unknown budget wallet");
    const plan=planBudgetUpdate(budgets,before,await this.getCategories(walletId),input);
    if(plan.unchanged)return {status:"already_current",before:plan.before,after:plan.after};
    if(input.execute!==true)return {status:"dry_run",before:plan.before,after:plan.after,item:plan.item};
    let pushFailed=false;try{await this.#pushTransactions([plan.item],"budget");}catch{pushFailed=true;}
    try{
      const verification=verifyBudgetUpdate(await this.getBudgets(),plan.after,!pushFailed);
      this._accounts=null;this._transactions=null;
      const balances=x=>x.map(w=>[w._id,String(w.balance)]).sort();
      const balancesUnchanged=JSON.stringify(balances(before))===JSON.stringify(balances(await this.getWallets()));
      return {status:verification.verified&&balancesUnchanged?(pushFailed?"verified_after_error":"verified"):"uncertain_not_retried",before:plan.before,after:plan.after,verification,balancesUnchanged,...(verification.verified&&!pushFailed?{knownLastPushedRevision:plan.after.version}:{})};
    }catch{return {status:"uncertain_not_retried",after:plan.after,message:"Fresh verification failed; no retry."};}
  }

  async getCategories(walletId) {
    ensureString(walletId, "walletId");
    const categories = await this.#pullCategories();
    return categories.filter(
      (c) => !c?.isDelete && (c?.account === walletId || c?.account?._id === walletId),
    );
  }

  // Mobile category inventory includes the global label hierarchy and the
  // wallet-local IDs actually referenced by transactions.
  async getCategoryInventory() {
    const accounts=(await this.#pullAccounts()).filter(w=>!w.isDelete);
    const categories=(await this.#pullCategories()).filter(c=>!c.isDelete);
    const labels=(await this.#pullAll("/sync/pull/label")).filter(l=>!l.isDelete);
    return {accounts,categories,labels};
  }

  async getCategoryCatalog() { return categoryCatalog(await this.getCategoryInventory()); }

  async manageCategory(params, operation) {
    this._accounts=null;this._categories=null;
    const inv=await this.getCategoryInventory();
    let plan=operation==="create"?planCreate(inv,params):planEdit(inv,params);
    let summary=categoryPlanSummary(plan);
    if(plan.unchanged)return {status:"already_current",...summary};
    if(params.execute!==true)return {status:"dry_run",...summary};
    // Two backend layers, NOT atomic. Verify category rows before touching
    // the label; never auto-retry a partially applied or ambiguous push.
    let categoryError=false;
    try{await this.#pushTransactions(plan.categoryItems,"category/v2");}catch{categoryError=true;}
    try{
      this._categories=null;
      const afterCategory=await this.getCategoryInventory();
      if(!verifyCategoryRows(afterCategory,plan))
        return {status:"uncertain_not_retried",stage:"categories",...summary,message:"Could not verify all category rows; label not pushed."};
      // The Android server may have already created a global root label.
      // Adopt it rather than creating a second one.
      if(operation==="create"){
        let autoLabel=findAutoLabel(afterCategory,plan);
        // Account sync may synthesize the label shortly after wallet rows
        // become visible. Read the label layer once more before a create.
        if(!autoLabel){
          const refreshed=await this.getCategoryInventory();
          if(!verifyCategoryRows(refreshed,plan))
            return {status:"uncertain_not_retried",stage:"categories",...summary,message:"Category rows changed before label write."};
          autoLabel=findAutoLabel(refreshed,plan);
        }
        if(autoLabel){plan=adoptAutoLabel(plan,autoLabel);summary=categoryPlanSummary(plan);}
      }
    }catch{return {status:"uncertain_not_retried",stage:"categories",...summary,message:"Category read-back failed; label not pushed."};}
    let labelError=false;
    try{await this.#pushTransactions([plan.labelItem],"label");}catch{labelError=true;}
    try{
      this._categories=null;
      const after=await this.getCategoryInventory();
      if(!verifyCategoryRows(after,plan)||!verifyCategoryLabel(after,plan))
        return {status:"uncertain_not_retried",stage:"label",...summary,message:"Review both layers before retrying."};
      return {status:categoryError||labelError?"verified_after_error":"verified",...summary};
    }catch{return {status:"uncertain_not_retried",stage:"label",...summary,message:"Final read-back failed; inspect before retrying."};}
  }

  async removeDuplicateCategoryLabel(params){
    this._accounts=null;this._categories=null;this._transactions=null;
    const p=planDuplicateLabelRemoval(await this.getCategoryInventory(),params.keepLabelId,params.duplicateLabelId,await this.#pullTransactions());
    if(params.execute!==true)return {status:"dry_run",keepLabelId:p.keepId,duplicateLabelId:p.duplicateId,categoryCount:p.beforeRows.length};
    let pushFailed=false;try{await this.#pushTransactions([p.item],"label")}catch{pushFailed=true;}
    try{this._categories=null;const ok=verifyDuplicateLabelRemoval(await this.getCategoryInventory(),p);return {status:ok?(pushFailed?"verified_after_error":"verified"):"uncertain_not_retried",keepLabelId:p.keepId,duplicateLabelId:p.duplicateId,categoryCount:p.beforeRows.length};}catch{return {status:"uncertain_not_retried",keepLabelId:p.keepId,duplicateLabelId:p.duplicateId};}
  }

  async deleteEmptyCategory(input){
    this._accounts=null;this._categories=null;this._transactions=null;
    const beforeWallets=await this.getWallets(),beforeTx=await this.#pullTransactions();
    const p=planEmptyCategoryRemoval(await this.getCategoryInventory(),beforeTx,await this.getLabelBudgets(),await this.getBudgets(),input);
    const summary={label:p.label.name,labelId:p.label.id,categoryCount:p.rows.length};
    if(input.execute!==true)return {status:"dry_run",...summary};
    let failed=false;
    try{await this.#pushTransactions(p.categoryItems,"category/v2");}catch{failed=true;}
    try{
      this._categories=null;const inv=await this.getCategoryInventory();
      if(!verifyEmptyCategoryRowsRemoved(inv,p))return {status:"uncertain_not_retried",stage:"categories",...summary};
      if(inv.labels.some(l=>l._id===p.label.id)){try{await this.#pushTransactions([p.labelItem],"label");}catch{failed=true;}}
      this._accounts=null;this._categories=null;this._transactions=null;
      const after=await this.getCategoryInventory(),afterTx=await this.#pullTransactions(),afterWallets=await this.getWallets();
      const txView=x=>x.filter(t=>!t.isDelete).map(t=>[t._id,t.account?._id,t.category?._id,String(t.amount),t.displayDate,t.note,!!t.exclude_report]).sort((a,b)=>a[0].localeCompare(b[0]));
      const ws=x=>x.map(w=>[w._id,String(w.balance)]).sort();
      const transactionsUnchanged=JSON.stringify(txView(beforeTx))===JSON.stringify(txView(afterTx)),balancesUnchanged=JSON.stringify(ws(beforeWallets))===JSON.stringify(ws(afterWallets));
      return {status:verifyEmptyCategoryRemoval(after,p)&&transactionsUnchanged&&balancesUnchanged?(failed?"verified_after_error":"verified"):"uncertain_not_retried",...summary,transactionsUnchanged,balancesUnchanged};
    }catch{return {status:"uncertain_not_retried",...summary,message:"Fresh verification failed; inspect before retry."};}
  }

  async getTransactions(walletId, startDate, endDate) {
    ensureString(walletId, "walletId");
    const start = ensureDateString(startDate);
    const end = ensureDateString(endDate);
    const transactions = await this.#pullTransactions();
    return transactions.filter((t) => {
      if (t?.isDelete || t?.account?._id !== walletId) return false;
      const day = typeof t?.displayDate === "string" ? t.displayDate.slice(0, 10) : "";
      return day >= start && day <= end;
    });
  }

  // Category ids on the mobile backend are the wallet-specific ids
  // themselves (the sync push takes them as-is), so resolution is a
  // lookup in the wallet's category list, by id or metadata. An
  // unknown id is rejected instead of being pushed blind.
  async ensureTransactionCategory(params) {
    const walletId=ensureString(params.walletId,"walletId");
    if((params.categoryId===undefined)===(params.categoryName===undefined))throw Error("Specify exactly one categoryId or categoryName");
    const selector=params.categoryId!==undefined?{categoryId:ensureString(params.categoryId,"categoryId"),type:params.type}:{categoryName:ensureString(params.categoryName,"categoryName"),type:params.type};
    if(selector.categoryName!==undefined&&![1,2].includes(selector.type))throw Error("Category name requires income/expense type");
    this._accounts=null;this._categories=null;
    const inv=await this.getCategoryInventory();
    const row=resolveTransactionCategory(inv,walletId,selector);
    if(row)return {status:"existing",category:row};
    if(!params.newCategory||selector.categoryId!==undefined)throw new MoneyloverApiError("Unknown category in specified wallet; create and verify the group before recording",{code:"UNKNOWN_CATEGORY"});
    const spec={...params.newCategory,name:selector.categoryName,type:selector.type};
    if(!spec.walletIds?.includes(walletId))throw Error("New group must include transaction wallet");
    const plan=planCreate(inv,spec);
    if(params.execute!==true)return {status:"category_creation_required",category:categoryPlanSummary(plan)};
    const created=await this.manageCategory({...spec,execute:true},"create");
    if(!["verified","verified_after_error"].includes(created.status))throw Error("Category creation not verified; no transaction recorded");
    this._accounts=null;this._categories=null;
    const fresh=resolveTransactionCategory(await this.getCategoryInventory(),walletId,selector);
    if(!fresh||!created.rows.some(r=>r.walletId===walletId&&r.id===fresh._id))throw Error("Created category could not be resolved; no transaction recorded");
    return {status:"created",category:fresh};
  }

  async #resolveCategory(walletId, categoryId) {
    const result=await this.ensureTransactionCategory({walletId,categoryId});
    return result.category;
  }

  async addTransaction(params) {
    if (!params || typeof params !== "object") throw new Error("params is required");
    const walletId = ensureString(params.walletId ?? params.WalletID, "walletId");
    const rawAmount = params.amount ?? params.Amount;
    const amount=exactAmount(rawAmount);
    const day = ensureDateString(params.date ?? params.Date);
    if(Number.isNaN(Date.parse(day+"T00:00:00Z"))||new Date(day+"T00:00:00Z").toISOString().slice(0,10)!==day)throw Error("Invalid date");
    const note = typeof params.note === "string" ? params.note : (params.Note ?? "");
    const {category}=await this.ensureTransactionCategory({walletId,categoryId:params.categoryId??params.CategoryID,categoryName:params.categoryName,type:params.type,newCategory:params.newCategory,execute:true});
    // Short-form sync object, as pushed by the Android app and by the
    // one-off scripts that recorded transactions on 2026-12-23.
    const item = {
      a: amount,
      ac: walletId,
      c: category._id ?? category.id,
      cp: [],
      dd: `${day}T00:00:00.000Z`,
      er: params.exclude_report ?? false,
      f: 1,
      gid: randomUUID().replaceAll("-", ""),
      im: [],
      md: "{}",
      mr: false,
      n: note,
      p: Array.isArray(params.with) ? params.with : [],
      version: 2,
    };
    await this.#pushTransactions([item]);
    this._transactions = null;
    // Verify by reading back: a push response alone does not prove the
    // transaction landed.
    const found = (await this.#pullTransactions()).find((t) => t?._id === item.gid);
    if (!found || found.isDelete || found.account?._id!==walletId || found.category?._id!==item.c || Number(found.category?.type)!==Number(category.type) || Boolean(found.exclude_report)!==Boolean(item.er) || Number(found.amount)!==amount || found.displayDate?.slice(0,10)!==day || (found.note??"")!==note) {
      throw new MoneyloverApiError(
        `Pushed transaction ${item.gid} was not found on read-back; verify before retrying to avoid a duplicate`,
        { code: "PUSH_NOT_VERIFIED" },
      );
    }
    return found;
  }

  // Partial update at the MCP boundary, full replace at Android sync boundary.
  // Existing gid remains unchanged. A dry-run never calls the push endpoint.
  async updateTransaction(params) {
    const gid = ensureString(params.transactionId, "transactionId");
    const walletId = ensureString(params.walletId, "walletId");
    this._transactions = null;
    const existing = (await this.#pullTransactions()).find(t => t?._id === gid && !t.isDelete);
    if (!existing || existing.account?._id !== walletId)
      throw new MoneyloverApiError("Active transaction not found in specified wallet", {code:"NOT_FOUND"});
    if (params.expected) {
      const e = params.expected;
      if (String(existing.amount) !== String(e.amount) ||
          existing.displayDate?.slice(0,10) !== e.date ||
          (existing.note ?? "") !== e.note ||
          existing.category?._id !== e.categoryId ||
          (e.excludeReport !== undefined && Boolean(existing.exclude_report) !== e.excludeReport))
        throw new MoneyloverApiError("Transaction changed since selection; read it again", {code:"CONFLICT"});
    }
    const current = await this.#resolveCategory(walletId, existing.category?._id);
    const target = params.categoryId === undefined ? current : await this.#resolveCategory(walletId, params.categoryId);
    const plan = planUpdate(existing, current, target, params);
    const summary = {before:plan.before,after:plan.after};
    if (!plan.changed) return {status:"already_current", ...summary};
    if (params.execute !== true) return {status:"dry_run", ...summary};
    let pushFailed = false;
    try { await this.#pushTransactions([plan.item]); }
    catch { pushFailed = true; } // Never retry a mutation after an ambiguous answer.
    try {
      this._transactions = null;
      const rows = await this.#pullTransactions();
      const found = rows.find(t => t?._id === gid);
      if (verifyUpdate(found, plan)) return {status:pushFailed?"verified_after_error":"verified",...summary};
      return {status:"uncertain_not_retried",...summary,message:"Read-back did not match the complete expected row; review before any retry."};
    } catch {
      return {status:"uncertain_not_retried",...summary,message:"Read-back failed; inspect the transaction before retrying."};
    }
  }

  // Replaces one excluded balance snapshot with its underlying real bank
  // statement entries. All balance and duplicate checks precede the sync push.
  async reconcileSnapshot(params) {
    this._transactions = null;
    const rows = await this.#pullTransactions();
    const categories = await this.getCategories(params.walletId);
    const plan = planSnapshot(rows, categories, params);
    const summary = {opening:plan.opening.after,entries:plan.created.map(x=>x.expected),expectedBalance:plan.balance};
    if (params.execute !== true) return {status:"dry_run",...summary};
    let pushFailed=false;
    try {await this.#pushTransactions(plan.items);} catch {pushFailed=true;}
    try {
      this._transactions=null;
      const verified=verifySnapshot(await this.#pullTransactions(),plan);
      return {status:verified.verified?(pushFailed?"verified_after_error":"verified"):"uncertain_not_retried",...summary,verification:verified};
    }catch{
      return {status:"uncertain_not_retried",...summary,message:"Fresh read-back failed; inspect IDs before considering recovery."};
    }
  }

  async reconcileTransferSnapshot(params) {
    this._transactions=null;
    const rows=await this.#pullTransactions();
    const sourceCats=await this.getCategories(params.sourceWalletId);
    const destCats=await this.getCategories(params.walletId);
    const p=planTransferSnapshot(rows,sourceCats,destCats,params);
    const summary={outgoing:p.source.after,opening:p.dest.opening.after,incoming:p.dest.created[0].expected,expectedSourceBalance:p.expectedSourceBalance,expectedDestinationBalance:p.dest.balance};
    if(params.execute!==true)return {status:"dry_run",...summary};
    let pushFailed=false;
    try{await this.#pushTransactions(p.items)}catch{pushFailed=true;}
    try{
      this._transactions=null;
      const verification=verifyTransferSnapshot(await this.#pullTransactions(),p);
      return {status:verification.verified?(pushFailed?"verified_after_error":"verified"):"uncertain_not_retried",...summary,verification};
    }catch{return {status:"uncertain_not_retried",...summary,message:"Fresh verification failed; inspect existing IDs before considering recovery."};}
  }

  async setWalletExcludeTotal(params) {
    this._accounts=null;this._transactions=null;
    const wallets=await this.getWallets();
    const w=wallets.find(x=>x._id===params.walletId);
    const plan=planWalletExclusion(w,params);
    const summary={before:walletPublic(plan.before),after:walletPublic(plan.after)};
    if(!plan.changed)return {status:"already_current",...summary};
    if(params.execute!==true)return {status:"dry_run",...summary};
    let pushFailed=false;
    try{await this.#pushTransactions([plan.item],"account");}catch{pushFailed=true;}
    try{
      this._accounts=null;this._transactions=null;
      const walletsAfter=await this.getWallets();
      const found=walletsAfter.find(x=>x._id===params.walletId);
      const verified=verifyWalletExclusion(found,plan);
      // Also ensure the operation didn't change another wallet or any balance.
      const restBefore=wallets.filter(x=>x._id!==params.walletId).map(x=>[x._id,x.name,String(x.balance),Boolean(x.exclude_total)]).sort();
      const restAfter=walletsAfter.filter(x=>x._id!==params.walletId).map(x=>[x._id,x.name,String(x.balance),Boolean(x.exclude_total)]).sort();
      if(!verified||JSON.stringify(restBefore)!==JSON.stringify(restAfter))return {status:"uncertain_not_retried",...summary,message:"Full wallet read-back did not match; inspect before retrying."};
      return {status:pushFailed?"verified_after_error":"verified",...summary,...includedTotals(walletsAfter)};
    }catch{return {status:"uncertain_not_retried",...summary,message:"Fresh verification failed; inspect before retrying."};}
  }

  async batchRetag(params){
    this._accounts=null;this._transactions=null;this._categories=null;
    const wallets=await this.getWallets();
    const rows=await this.#pullTransactions();
    const categories=new Map(),inventory=await this.getCategoryInventory();
    for(const u of params.updates){if(!resolveTransactionCategory(inventory,u.walletId,{categoryId:u.categoryId}))throw Error("Target group not found in wallet");}
    for(const walletId of new Set(params.updates.map(x=>x.walletId)))categories.set(walletId,await this.getCategories(walletId));
    const plan=planBatchRetag(rows,categories,params.updates);
    const summary={updates:plan.plans.map(p=>({before:p.before,after:p.after})),count:plan.items.length};
    if(!plan.items.length)return {status:"already_current",...summary};
    if(params.execute!==true)return {status:"dry_run",...summary};
    let pushFailed=false;
    try{await this.#pushTransactions(plan.items)}catch{pushFailed=true;}
    try{
      this._transactions=null;
      const fresh=await this.#pullTransactions();
      const verification=verifyBatchRetag(fresh,plan);
      const balanceSnapshot=x=>x.map(w=>[w._id,String(w.balance)]).sort();
      const balancesUnchanged=JSON.stringify(balanceSnapshot(wallets))===JSON.stringify(balanceSnapshot(await this.getWallets()));
      return {status:verification.verified&&balancesUnchanged?(pushFailed?"verified_after_error":"verified"):"uncertain_not_retried",count:plan.items.length,verification,balancesUnchanged};
    }catch{return {status:"uncertain_not_retried",count:plan.items.length,message:"Fresh verification failed; inspect IDs before retrying."};}
  }

  // Delete by pushing the same short-form object with the delete flag
  // (f: 3) and the existing gid, then verify it is gone or marked
  // deleted on read-back.
  async deleteTransaction(transactionId) {
    const gid = ensureString(transactionId, "transactionId");
    const existing = (await this.#pullTransactions()).find((t) => t?._id === gid);
    if (!existing) {
      throw new MoneyloverApiError(`Transaction ${gid} not found`, {
        code: "NOT_FOUND",
      });
    }
    const item = {
      a: Number(existing.amount),
      ac: existing.account?._id,
      c: existing.category?._id,
      cp: existing.campaign ?? [],
      dd: existing.displayDate,
      er: existing.exclude_report ?? false,
      f: 3,
      gid,
      isDelete: true,
      im: existing.images ?? [],
      md: existing.metadata ?? "{}",
      mr: existing.mark_report ?? false,
      n: existing.note ?? "",
      p: existing.with ?? [],
      version: 2,
    };
    await this.#pushTransactions([item]);
    this._transactions = null;
    const after = (await this.#pullTransactions()).find((t) => t?._id === gid);
    if (after && !after.isDelete) {
      throw new MoneyloverApiError(
        `Delete of transaction ${gid} was not verified on read-back`,
        { code: "DELETE_NOT_VERIFIED" },
      );
    }
    return { deleted: gid };
  }

  async #pushTransactions(items, kind = "transaction/v2") {
    if (!["transaction/v2", "account", "category/v2", "label", "budget"].includes(kind)) throw new Error("Unsupported sync kind");
    // Final guard at the transport boundary: every new/updated transaction,
    // including batch and reconciliation paths, must reference an active wallet
    // category and matching label read from the server, never an invented ID.
    if(kind==="transaction/v2"&&items.some(x=>x.f===1||x.f===2)){
      this._accounts=null;this._categories=null;
      const inventory=await this.getCategoryInventory();
      for(const x of items.filter(x=>x.f===1||x.f===2)){
        const actual=resolveTransactionCategory(inventory,x.ac,{categoryId:x.c});
        if(!actual||actual._id!==x.c)throw Error("Transaction category ID is not verified in its wallet; no push");
      }
    }
    const writeAppVersion=kind==="budget"?"7158":APP_VERSION;
    const response = await fetch(`${REVO_BASE_URL}/sync/push/${kind}`, {
      method: "POST",
      headers: {
        ...MobileMoneyloverClient.#appHeaders(this.client, this.token),
        appversion:writeAppVersion,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        data: JSON.stringify({ d: items }),
        av: Number(writeAppVersion),
        pl: 1,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw new MoneyloverApiError(
        "Failed to parse JSON response from /sync/push/transaction/v2",
        { code: response.status },
      );
    }
    if (!response.ok || payload?.status === false) {
      throw new MoneyloverApiError(
        payload?.message || `Mobile API request failed: HTTP ${response.status} - /sync/push/transaction/v2`,
        { code: payload?.error ?? response.status, detail: payload },
      );
    }
    // The push answer is {status, data: [{gid, syncFlag}], failedItems};
    // a gid in failedItems or missing from data means it did not land.
    const failed = new Set(
      (payload?.failedItems ?? []).map((i) => i?.gid ?? i),
    );
    const accepted = new Set((payload?.data ?? []).map((i) => i?.gid));
    for (const item of items) {
      if (failed.has(item.gid) || !accepted.has(item.gid)) {
        throw new MoneyloverApiError(
          `Push of transaction ${item.gid} was not accepted by the server`,
          { code: "PUSH_REJECTED", detail: payload },
        );
      }
    }
    return payload.data;
  }
}

export default MobileMoneyloverClient;
