--[[
  BloxyTurn bot for Pet Simulator 99  --  one file, deposits and withdrawals
  ---------------------------------------------------------------------------
  Run on the bot account with an executor (Delta, Solara, Wave...).

  What it does
    deposit   : accepts the player's trade, reads what they gave, reports it to the site.
                also claims mailbox gifts and reports those.
    withdraw  : pays queued jobs. Gems are mailed (transport=mailbox), pets are handed
                over in a trade when that player opens one (transport=trade).

  Config below: API_BASE, API_KEY, ROLE, WITHDRAW_VIA.
  API_KEY must be exactly the BOT_API_KEY secret set on the Worker.
]]

--=========================  config  =========================
local API_BASE     = "https://bloxyturn.freebuff.site"
local API_KEY      = "PASTE_YOUR_BOT_API_KEY"
local VERSION      = "1.0"
local ROLE         = "both"    -- "deposit" | "withdraw" | "both"
local WITHDRAW_VIA = "both"    -- "trade" | "mailbox" | "both"  (both = mail gems, trade pets)
local GAME_LINK    = "https://www.roblox.com/games/8737899170"

local HEARTBEAT_EVERY  = 20    -- seconds (the site marks a bot offline after 90s)
local WITHDRAW_EVERY   = 15    -- seconds between mailbox payout passes
local MAILBOX_EVERY    = 25    -- seconds between gift-claim passes
local WITHDRAWAL_DELAY = 2.5   -- seconds between two payouts (avoid remote spam)
local CLAIM_DELAY      = 2     -- seconds between two mail claims
local TRADE_TIMEOUT    = 240   -- walk away from an idle trade
local MAX_ITEMS_OUT    = 10    -- withdrawals delivered in one trade
local DEBUG            = false -- true = print every trade/mail detail once, to calibrate
local STATE_FILE       = "bloxyturn_bot_state.json"

--=========================  services  =========================
local Players = game:GetService("Players")
local RS = game:GetService("ReplicatedStorage")
local HttpService = game:GetService("HttpService")
local LP = Players.LocalPlayer
local BOT_NAME = (LP and LP.Name) or "BloxyBot"

-- single instance guard: two copies double-pay
local GENV = (typeof(getgenv) == "function" and getgenv()) or _G
if GENV.__BLOXY_BOT_STAMP and (os.clock() - GENV.__BLOXY_BOT_STAMP) < 30 then
  print("[BLOXY] another copy is already running - this one exits")
  return
end
GENV.__BLOXY_BOT_STAMP = os.clock()

--=========================  panel + log  =========================
local panelLines, panelLabel = {}, nil
pcall(function()
  local gui = Instance.new("ScreenGui")
  gui.Name = "BloxyBot"
  gui.ResetOnSpawn = false
  gui.Parent = (typeof(gethui) == "function" and gethui()) or game:GetService("CoreGui")
  local f = Instance.new("Frame")
  f.Size = UDim2.new(0.42, 0, 0.26, 0)
  f.Position = UDim2.new(0.02, 0, 0.02, 0)
  f.BackgroundColor3 = Color3.fromRGB(12, 8, 34)
  f.BackgroundTransparency = 0.15
  f.BorderSizePixel = 0
  f.Parent = gui
  panelLabel = Instance.new("TextLabel")
  panelLabel.Size = UDim2.new(1, -14, 1, -14)
  panelLabel.Position = UDim2.new(0, 7, 0, 7)
  panelLabel.BackgroundTransparency = 1
  panelLabel.TextColor3 = Color3.fromRGB(230, 230, 245)
  panelLabel.TextXAlignment = Enum.TextXAlignment.Left
  panelLabel.TextYAlignment = Enum.TextYAlignment.Top
  panelLabel.TextWrapped = true
  panelLabel.TextSize = 12
  panelLabel.Font = Enum.Font.Code
  panelLabel.Text = "BloxyTurn bot starting..."
  panelLabel.Parent = f
end)

local RemoteQ = {}
local STAGE = "starting"
local function screen(s)
  table.insert(panelLines, tostring(s):sub(1, 150))
  while #panelLines > 13 do table.remove(panelLines, 1) end
  if panelLabel then
    pcall(function()
      panelLabel.Text = "BloxyTurn bot " .. VERSION .. "  [" .. STAGE .. "]\n" .. table.concat(panelLines, "\n")
    end)
  end
end
local function setStage(s) STAGE = s screen("-> " .. s) end
local function ts() return os.date("!%Y-%m-%d %H:%M:%SZ") end
local function queueRemote(level, tag, msg)
  table.insert(RemoteQ, { level = level, tag = tag, msg = tostring(msg):sub(1, 380), at = os.time() })
  while #RemoteQ > 120 do table.remove(RemoteQ, 1) end
end
local function log(tag, msg)
  print(("[%s] %s %s"):format(tag, ts(), tostring(msg)))
  screen(tag .. " " .. tostring(msg))
  queueRemote("info", tag, msg)
end
local function wlog(tag, msg)
  warn(("[%s] %s %s"):format(tag, ts(), tostring(msg)))
  screen("! " .. tag .. " " .. tostring(msg))
  queueRemote("warn", tag, msg)
end

--=========================  http  =========================
local httpFns = {}
local function addHttp(name, fn) if typeof(fn) == "function" then table.insert(httpFns, { name = name, fn = fn }) end end
addHttp("request", (typeof(request) == "function" and request) or nil)
addHttp("http_request", (typeof(http_request) == "function" and http_request) or nil)
addHttp("http", (typeof(http) == "function" and http) or nil)
pcall(function() addHttp("syn.request", syn and syn.request) end)
pcall(function() addHttp("http.request", http and http.request) end)

local function doRequest(req)
  for _, h in ipairs(httpFns) do
    local ok, res = pcall(h.fn, req)
    if ok and type(res) == "table" then return res end
  end
  -- last resort: the game service (works on some executors, POST only)
  local ok, res = pcall(function()
    return HttpService:RequestAsync({
      Url = req.Url,
      Method = req.Method,
      Headers = req.Headers,
      Body = req.Body,
    })
  end)
  if ok and type(res) == "table" then
    return { StatusCode = res.StatusCode, Body = res.Body, Success = res.Success }
  end
  return nil, "no working http function (executor blocks requests)"
end

local function apiOnce(method, path, bodyTable)
  local headers = { ["X-Bot-Key"] = API_KEY, ["Accept"] = "application/json" }
  local body = nil
  if bodyTable ~= nil then
    local okE, enc = pcall(function() return HttpService:JSONEncode(bodyTable) end)
    if not okE then return nil, "JSONEncode failed: " .. tostring(enc), 0 end
    body = enc
    headers["Content-Type"] = "application/json"
  end
  local ok, res = doRequest({ Url = API_BASE .. path, Method = method, Headers = headers, Body = body })
  if not ok or type(res) ~= "table" then return nil, "request failed: " .. tostring(res), 0 end
  local code = tonumber(res.StatusCode or res.status or 0) or 0
  local success = res.Success
  if success == nil then success = (code >= 200 and code < 300) end
  local raw = res.Body or res.body or ""
  if not success then return nil, ("HTTP %s: %s"):format(tostring(code), tostring(raw):sub(1, 240)), code end
  if raw == "" then return {}, nil, code end
  local okd, decoded = pcall(function() return HttpService:JSONDecode(raw) end)
  if not okd then return nil, ("bad JSON: %s"):format(tostring(raw):sub(1, 200)), code end
  return decoded, nil, code
end

local function api(method, path, bodyTable, tries)
  tries = tries or 3
  local lastErr
  for i = 1, tries do
    local data, err, code = apiOnce(method, path, bodyTable)
    if data then return data end
    lastErr = err
    if code == 401 or code == 403 then return nil, err end
    task.wait(1.2 * i)
  end
  return nil, lastErr
end

--=========================  state  =========================
-- paid    : [withdrawalId] = uuid, mailed/handed over but not yet confirmed by the site
-- deposits: [uuid] = row, claimed in game but not yet confirmed by the site
local State = { paid = {}, deposits = {}, inflight = nil }
local cur, lastTrade = nil, nil -- the trade being handled right now (used by the payout pass too)

local function countKeys(t)
  local n = 0
  for _ in pairs(t) do n = n + 1 end
  return n
end

local function saveState()
  if typeof(writefile) ~= "function" then return end
  pcall(function() writefile(STATE_FILE, HttpService:JSONEncode(State)) end)
end

local function loadState()
  if typeof(isfile) ~= "function" or typeof(readfile) ~= "function" then return end
  local ok = pcall(function()
    if not isfile(STATE_FILE) then return end
    local raw = readfile(STATE_FILE)
    if not raw or raw == "" then return end
    local d = HttpService:JSONDecode(raw)
    if type(d) == "table" then
      State.paid = type(d.paid) == "table" and d.paid or {}
      State.deposits = type(d.deposits) == "table" and d.deposits or {}
      State.inflight = d.inflight
    end
  end)
  if not ok then State = { paid = {}, deposits = {}, inflight = nil } end
end

--=========================  game save  =========================
-- The bot's own inventory: diamonds and pets. require() first, memory scan as fallback.
local SaveMod, SaveFn

local function looksLikeSave(t)
  if type(t) ~= "table" then return false end
  local inv = rawget(t, "Inventory")
  return type(inv) == "table" and type(rawget(inv, "Currency")) == "table"
end

local function findSaveIn(v, depth)
  if type(v) ~= "table" then return nil end
  if looksLikeSave(v) then return v end
  depth = depth or 0
  if depth >= 2 then return nil end
  for _, x in pairs(v) do
    local r = findSaveIn(x, depth + 1)
    if r then return r end
  end
  return nil
end

local function GetSave()
  if type(SaveFn) == "function" then
    local ok, s = pcall(SaveFn)
    if ok and type(s) == "table" then return s end
  end
  local mod = RS:FindFirstChild("Library") and RS.Library:FindFirstChild("Client") and RS.Library.Client:FindFirstChild("Save")
  if mod then
    local req = require
    pcall(function()
      if typeof(getrenv) == "function" then
        local env = getrenv()
        if type(env) == "table" and typeof(env.require) == "function" then req = env.require end
      end
    end)
    local ok, m = pcall(req, mod)
    if ok and type(m) == "table" and typeof(m.Get) == "function" then
      SaveMod = m
      SaveFn = function() return m.Get() end
      local ok2, s = pcall(SaveFn)
      if ok2 and type(s) == "table" then return s end
    end
  end
  if typeof(getgc) == "function" then
    local found
    pcall(function()
      for _, v in ipairs(getgc(true)) do
        if type(v) == "table" and looksLikeSave(v) then found = v break end
      end
    end)
    if found then
      SaveFn = function() return found end
      return found
    end
  end
  return nil
end

local function currencyKey()
  local save = GetSave()
  if not save or not save.Inventory then return nil, 0 end
  for key, v in pairs(save.Inventory.Currency or {}) do
    if type(v) == "table" and v.id == "Diamonds" then return key, tonumber(v._am) or 0 end
  end
  return nil, 0
end

local function currentGems()
  local _, amt = currencyKey()
  return amt
end

local function petsInventory()
  local save = GetSave()
  if not save or not save.Inventory then return {} end
  return save.Inventory.Pet or {}
end

--=========================  helpers  =========================
local function parseAmount(a)
  if type(a) == "number" then return math.floor(a) end
  local s = tostring(a or ""):lower():gsub("[%s,]", "")
  if s == "" then return nil end
  local num, suffix = s:match("^([%d%.]+)([kmbt]?)$")
  if not num then return nil end
  local n = tonumber(num)
  if not n then return nil end
  if suffix == "k" then n = n * 1e3
  elseif suffix == "m" then n = n * 1e6
  elseif suffix == "b" then n = n * 1e9
  elseif suffix == "t" then n = n * 1e12 end
  return math.floor(n)
end

local function cleanName(s)
  s = tostring(s or "")
  s = s:gsub("^%s+", ""):gsub("%s+$", ""):gsub("^@", "")
  return s
end

local function usernameToId(username)
  username = cleanName(username)
  if username == "" then return nil, "empty username" end
  local ok, res = pcall(function() return Players:GetUserIdFromNameAsync(username) end)
  if not ok then return nil, tostring(res) end
  return tonumber(res)
end

local function idToUsername(id)
  if not id then return nil end
  local ok, res = pcall(function() return Players:GetNameFromUserIdAsync(tonumber(id)) end)
  if ok then return res end
  return nil
end

local function variantOf(pt, sh)
  local base = "Normal"
  if tonumber(pt) == 1 then base = "Golden"
  elseif tonumber(pt) == 2 then base = "Rainbow" end
  if not sh then return base end
  if base == "Normal" then return "Shiny" end
  return "Shiny " .. base
end

-- split "Shiny Golden Huge Cat" into base name + pt + sh
local function splitVariant(name, pt, sh)
  local n = cleanName(name)
  local lower = n:lower()
  local isShiny = sh and true or false
  if lower:sub(1, 6) == "shiny " then isShiny = true n = n:sub(7) lower = n:lower() end
  if lower:sub(1, 7) == "golden " then pt = 1 n = n:sub(8) lower = n:lower()
  elseif lower:sub(1, 8) == "rainbow " then pt = 2 n = n:sub(9) end
  return n, tonumber(pt) or 0, isShiny
end

--=========================  catalogue  =========================
local knownPets, petVariants, iconToPet, petsLoadedAt = {}, {}, {}, 0

local function loadCatalogue(force)
  if not force and (os.clock() - petsLoadedAt) < 600 and next(knownPets) ~= nil then return end
  local d = api("GET", "/api/bot/pets", nil, 2)
  if not d or type(d.pets) ~= "table" then return end
  local pets, icons, variants = {}, {}, {}
  for _, p in ipairs(d.pets) do
    if p.name then
      local full = tostring(p.name)
      local variant = tostring(p.variant or "Normal")
      local key = full:lower()
      if not pets[key] then pets[key] = full end
      variants[key .. "|" .. variant:lower()] = true
      -- the catalogue writes "Golden Huge Pixel Bee"; the game reports "Huge Pixel Bee" + pt=1
      local bare = full:gsub("^[Ss]hiny%s+", ""):gsub("^[Gg]olden%s+", ""):gsub("^[Rr]ainbow%s+", "")
      if bare ~= full then
        local bkey = bare:lower()
        if not pets[bkey] then pets[bkey] = bare end
        variants[bkey .. "|" .. variant:lower()] = true
      end
      if p.thumbnail_id and tostring(p.thumbnail_id) ~= "" then
        icons[tostring(p.thumbnail_id)] = full
      end
    end
  end
  knownPets, iconToPet, petVariants = pets, icons, variants
  petsLoadedAt = os.clock()
  log("CATALOGUE", ("%d pets known"):format(countKeys(knownPets)))
end

local function canonicalPet(name)
  local key = cleanName(name):lower()
  return knownPets[key] or cleanName(name)
end

-- True when the site can price this exact pet + variant. Unknown variants are refused so a
-- player is never credited the Normal price for a Golden or Shiny pet.
local function priceable(name, pt, sh)
  if next(petVariants) == nil then return true end
  local base, p, s = splitVariant(name, pt, sh)
  return petVariants[base:lower() .. "|" .. variantOf(p, s):lower()] == true
end

--=========================  mailbox  =========================
local function netRemote(name)
  local net = RS:FindFirstChild("Network")
  return net and net:FindFirstChild(name) or nil
end

local function mailboxUI()
  local ok, guiMod = pcall(function() return require(RS.Library.Client.GUI) end)
  if not ok or type(guiMod) ~= "table" or not guiMod.MailboxMachine then return nil end
  local ok2, box = pcall(function() return guiMod.MailboxMachine() end)
  if not ok2 or type(box) ~= "table" or not box.Frame then return nil end
  return box
end

-- Mailbox: Send refuses with (false, reason) instead of throwing, so the return value matters.
local function mailSend(username, subject, category, itemKey, amount)
  local remote = netRemote("Mailbox: Send")
  if not remote then return false, "Mailbox: Send remote not found" end
  local ok, r1, r2 = pcall(function()
    return remote:InvokeServer(tostring(username), subject, category, itemKey, amount)
  end)
  if not ok then return false, tostring(r1) end
  if r1 == false then return false, tostring(r2 or "mailbox refused") end
  return true
end

local function mailGems(username, amount)
  local key, have = currencyKey()
  if not key then return false, "Diamonds entry not found in save", true end
  amount = math.floor(tonumber(amount) or 0)
  if amount <= 0 then return false, "amount must be > 0", true end
  if have < amount then
    return false, ("OUT OF STOCK: bot has %d gems, needs %d"):format(have, amount), false, true
  end
  return mailSend(username, "BloxyTurn - Withdrawal", "Currency", key, amount)
end

local function findPetUid(name, pt, sh, used)
  local wantName, wantPt, wantSh = splitVariant(name, pt, sh)
  local bestUid, bestScore = nil, -1
  for uid, p in pairs(petsInventory()) do
    if type(p) == "table" and not (used and used[uid]) then
      if tostring(p.id) == wantName then
        local score = 0
        if (tonumber(p.pt) or 0) == wantPt then score = score + 2 end
        if (p.sh and true or false) == wantSh then score = score + 1 end
        if score > bestScore then bestUid, bestScore = uid, score end
      end
    end
  end
  return bestUid
end

local function mailPet(username, name, pt, sh)
  local uid = findPetUid(name, pt, sh)
  if not uid then
    return false, ("OUT OF STOCK: no %s (%s) in the bot's inventory"):format(tostring(name), variantOf(pt, sh)), false, true
  end
  return mailSend(username, "BloxyTurn - Withdrawal", "Pet", uid, 1)
end

--=========================  mailbox deposits  =========================
local function textLabels(root)
  local out = {}
  for _, d in ipairs(root:GetDescendants()) do
    if d:IsA("TextLabel") then table.insert(out, d) end
  end
  return out
end

local function pickSender(texts)
  for _, t in ipairs(texts) do
    local s = tostring(t.Text or "")
    if s:match("^@[%w_]+") then return s end
  end
  for _, t in ipairs(texts) do
    local at = tostring(t.Text or ""):match("@[%w_]+")
    if at then return at end
  end
  return nil
end

local function pickQuantity(texts)
  for _, t in ipairs(texts) do
    local token = tostring(t.Text or ""):match("[xX]%s*([%d][%d,%.]*%s*[kKmMbBtT]?)")
    if token and token ~= "" then return (token:gsub("%s+", "")) end
  end
  for _, t in ipairs(texts) do
    local token = tostring(t.Text or ""):match("(%d[%d,%.]*%s*[kKmMbBtT])")
    if token and token ~= "" then return (token:gsub("%s+", "")) end
  end
  for _, t in ipairs(texts) do
    local s = tostring(t.Text or "")
    if not s:lower():find("ago") then
      local token = s:match("^%s*(%d[%d,%.]*)%s*$")
      if token and token ~= "" then return token end
    end
  end
  return nil
end

local function stringsIn(t, out, depth, seen)
  out = out or {}
  depth = depth or 0
  seen = seen or {}
  if type(t) == "string" then
    table.insert(out, t)
  elseif type(t) == "table" and depth < 5 and not seen[t] then
    seen[t] = true
    for _, v in pairs(t) do stringsIn(v, out, depth + 1, seen) end
  end
  return out
end

local mailDataCache = {}
local function findMailData(uuid)
  if mailDataCache[uuid] ~= nil then return mailDataCache[uuid] or nil end
  local ok, res = pcall(function()
    local save = GetSave()
    if not save then return nil end
    local function matches(v)
      return type(v) == "table" and (v.uuid == uuid or v.Uuid == uuid or v._uuid == uuid or v.id == uuid)
    end
    local function walk(t, depth, visited)
      if type(t) ~= "table" or visited[t] or depth > 5 then return nil end
      visited[t] = true
      if type(t[uuid]) == "table" then return t[uuid] end
      for _, v in pairs(t) do
        if matches(v) then return v end
      end
      for _, v in pairs(t) do
        if type(v) == "table" then
          local r = walk(v, depth + 1, visited)
          if r then return r end
        end
      end
      return nil
    end
    for _, key in ipairs({ "Mailbox", "Mail", "Gifts", "MailboxInbox", "Inbox" }) do
      if type(save[key]) == "table" then
        local r = walk(save[key], 0, {})
        if r then return r end
      end
    end
    if type(save.Inventory) == "table" then
      for _, key in ipairs({ "Mailbox", "Mail", "Gifts" }) do
        if type(save.Inventory[key]) == "table" then
          local r = walk(save.Inventory[key], 0, {})
          if r then return r end
        end
      end
    end
    return walk(save, 0, {})
  end)
  local data = (ok and res) or nil
  mailDataCache[uuid] = data or false
  return data
end

-- The mail record in the save carries pt/sh for the pet inside it.
local function variantFromData(data)
  local found
  local seen = {}
  local function walk(t, depth)
    if found or type(t) ~= "table" or depth > 4 or seen[t] then return end
    seen[t] = true
    if t.id ~= nil and (t.pt ~= nil or t.sh ~= nil) then
      found = { pt = tonumber(t.pt) or 0, sh = t.sh and true or false }
      return
    end
    for _, v in pairs(t) do
      if type(v) == "table" then walk(v, depth + 1) end
    end
  end
  walk(data, 0)
  return found
end

-- Returns "gems", "pet"+name, how, and the pet variant when the save knows it.
-- Unknown mail is left unclaimed so nothing is ever lost.
local function classifyMail(texts, uuid, hasSuffixQty, imgs)
  local data = uuid and findMailData(uuid)
  if data then
    local strs = stringsIn(data)
    for _, s in ipairs(strs) do
      if s == "Diamonds" then return "gems", nil, "save" end
    end
    for _, s in ipairs(strs) do
      local hit = knownPets[tostring(s):lower()]
      if hit then
        local v = variantFromData(data)
        return "pet", hit, "save", v
      end
    end
    return nil, nil, "save-other"
  end
  for _, t in ipairs(texts) do
    local s = tostring(t.Text or ""):gsub("^%s+", ""):gsub("%s+$", "")
    local hit = knownPets[s:lower()]
    if hit then return "pet", hit, "ui" end
  end
  for _, id in ipairs(imgs or {}) do
    if iconToPet[id] then return "pet", iconToPet[id], "icon" end
  end
  for _, t in ipairs(texts) do
    local s = tostring(t.Text or ""):lower()
    if s:find("diamond") or s:find("gem") then return "gems", nil, "ui" end
  end
  if hasSuffixQty then return "gems", nil, "qty" end
  return nil
end

local function collectMails()
  local box = mailboxUI()
  if not box then return {} end
  local gifts = box.Frame:FindFirstChild("GiftsFrame")
  if not gifts then return {} end
  local items = gifts:FindFirstChild("ItemsFrame")
  if not items then return {} end
  local out = {}
  for _, child in ipairs(items:GetChildren()) do
    local usable = child:IsA("Frame") or child:IsA("ImageButton") or child:IsA("ImageLabel")
    if usable and not child:GetAttribute("Template") then
      local texts = textLabels(child)
      local imgs = {}
      for _, d in ipairs(child:GetDescendants()) do
        if d:IsA("ImageLabel") or d:IsA("ImageButton") then
          local id = tostring(d.Image):match("(%d+)$")
          if id then table.insert(imgs, id) end
        end
      end
      local qtyTok = pickQuantity(texts)
      local hasSuffixQty = qtyTok ~= nil and tostring(qtyTok):match("[kKmMbBtT]$") ~= nil
      local kind, petName, howFound, petVariant = classifyMail(texts, child.Name, hasSuffixQty, imgs)
      table.insert(out, {
        uuid = child.Name,
        sender = pickSender(texts),
        qty = qtyTok,
        kind = kind,
        pet = petName,
        variant = petVariant,
      })
      if DEBUG then
        log("MAILDBG", ("uuid=%s kind=%s pet=%s qty=%s sender=%s"):format(
          tostring(child.Name), tostring(kind), tostring(petName), tostring(qtyTok), tostring(pickSender(texts))))
      end
    end
  end
  return out
end

--=========================  reporting  =========================
local function flushDeposits()
  if countKeys(State.deposits) == 0 then return end
  local arr = {}
  for _, row in pairs(State.deposits) do table.insert(arr, row) end
  local resp, err = api("POST", "/api/bot/deposit", { deposits = arr })
  if not resp then
    wlog("DEPOSIT", ("site unreachable, keeping %d deposit(s) to retry: %s"):format(#arr, tostring(err)))
    return
  end
  local results = resp.results or {}
  for uuid, row in pairs(State.deposits) do
    local r = results[uuid]
    if r == "credited" or r == "duplicate" or r == "invalid" or r == "unknown_pet" then
      log("DEPOSIT", ("%s -> %s"):format(tostring(uuid), tostring(r)))
      State.deposits[uuid] = nil
    elseif r == nil then
      wlog("DEPOSIT", ("%s missing from the answer, will retry"):format(tostring(uuid)))
    end
  end
  saveState()
end

local function flushPaid()
  if countKeys(State.paid) == 0 then return end
  local r, err = api("POST", "/api/bot/processed", { withdrawals = State.paid })
  if r then
    log("WITHDRAW", ("confirmed %d payout(s) with the site"):format(countKeys(State.paid)))
    State.paid = {}
    saveState()
  else
    wlog("WITHDRAW", "could not confirm payouts yet (will retry, NOT re-paying): " .. tostring(err))
  end
end

local function reportFailed(id, reason, permanent, noStock)
  local body = { withdrawals = {} }
  body.withdrawals[tostring(id)] = {
    reason = tostring(reason):sub(1, 180),
    permanent = permanent and true or false,
    no_stock = noStock and true or false,
  }
  local r, err = api("POST", "/api/bot/failed", body, 2)
  if not r then wlog("WITHDRAW", ("could not report failure for %s: %s"):format(tostring(id), tostring(err))) end
end

local function addDeposit(row)
  if State.deposits[row.uuid] then return end
  State.deposits[row.uuid] = row
  saveState()
end

--=========================  mailbox deposits + payouts  =========================
local function claimMailboxDeposits()
  if ROLE == "withdraw" then return end
  loadCatalogue()
  flushDeposits()
  local mails = collectMails()
  if #mails == 0 then return end
  local claim = netRemote("Mailbox: Claim")
  if not claim then wlog("DEPOSIT", "Mailbox: Claim remote not found") return end
  local claimed = 0
  for _, mail in ipairs(mails) do
    if not State.deposits[mail.uuid] then
      local senderId, senderErr
      if mail.sender then senderId, senderErr = usernameToId(mail.sender) end
      local qty = mail.qty and parseAmount(mail.qty) or nil
      local problem
      if not mail.kind then
        problem = "unrecognised item (left in the mailbox)"
      elseif not senderId then
        problem = "cannot resolve sender " .. tostring(mail.sender) .. ": " .. tostring(senderErr)
      elseif mail.kind == "gems" and (not qty or qty <= 0) then
        problem = "cannot read the gem amount"
      elseif mail.kind == "pet" and not priceable(mail.pet, mail.variant and mail.variant.pt or 0, mail.variant and mail.variant.sh) then
        problem = "cannot price " .. variantOf(mail.variant and mail.variant.pt or 0, mail.variant and mail.variant.sh) .. " " .. tostring(mail.pet)
      end
      if problem then
        wlog("DEPOSIT", ("skipped %s: %s"):format(tostring(mail.uuid), problem))
      else
        local ok, res = pcall(function() return claim:InvokeServer({ mail.uuid }) end)
        if ok and res then
          addDeposit({
            uuid = tostring(mail.uuid),
            roblox_id = tostring(senderId),
            username = cleanName(mail.sender),
            pet = mail.kind == "pet" and mail.pet or nil,
            variant = mail.kind == "pet" and variantOf(mail.variant and mail.variant.pt or 0, mail.variant and mail.variant.sh) or nil,
            pt = (mail.variant and mail.variant.pt) or 0,
            sh = (mail.variant and mail.variant.sh) and 1 or 0,
            qty = mail.kind == "gems" and math.floor(qty) or 0,
            source = "mailbox",
          })
          claimed = claimed + 1
          log("DEPOSIT", ("claimed %s from %s: %s"):format(tostring(mail.uuid), tostring(mail.sender),
            mail.kind == "pet" and tostring(mail.pet) or (tostring(qty) .. " gems")))
        else
          wlog("DEPOSIT", ("claim failed for %s: %s"):format(tostring(mail.uuid), tostring(ok and "refused" or res)))
        end
        task.wait(CLAIM_DELAY)
      end
    end
  end
  if claimed > 0 then flushDeposits() end
end

local function isPermanentSendError(msg)
  msg = tostring(msg):lower()
  return msg:find("not found") ~= nil or msg:find("does not exist") ~= nil
    or msg:find("invalid user") ~= nil or msg:find("cannot send") ~= nil
    or msg:find("can't send") ~= nil or msg:find("yourself") ~= nil or msg:find("banned") ~= nil
end

local function fetchQueue()
  local d, err = api("GET", "/api/bot/withdrawals?bot=" .. HttpService:UrlEncode(BOT_NAME), nil, 2)
  if not d or type(d.withdrawals) ~= "table" then
    if err then wlog("WITHDRAW", "queue fetch failed: " .. tostring(err)) end
    return {}
  end
  return d.withdrawals
end

-- A pet job that waits this long is mailed instead of traded, so nothing sits forever.
local STALE_TRADE_MAIL = 900

local function payByMailbox()
  if ROLE == "deposit" or WITHDRAW_VIA == "trade" then return end
  flushPaid()
  local list = fetchQueue()
  if #list == 0 then return end
  local now = os.time()
  for _, w in ipairs(list) do
    local id = tostring(w.id or "")
    -- trade jobs are handed over in a trade; only mail them when they have waited too long
    local waitLong = (now - math.floor((tonumber(w.created) or 0) / 1000)) > STALE_TRADE_MAIL
    local inTrade = cur ~= nil and cur.other ~= nil
      and cleanName(cur.other.Name):lower() == cleanName(w.username):lower()
    local mailIt = WITHDRAW_VIA == "mailbox"
      or tostring(w.transport or "trade") == "mailbox"
      or waitLong
    if id ~= "" and not State.paid[id] and mailIt and not inTrade then
      local username = cleanName(w.username)
      if username == "" and w.roblox_id then username = idToUsername(w.roblox_id) or "" end
      local ok, res, permanent, noStock
      if username == "" then
        ok, res, permanent = false, "no roblox username", true
      elseif w.type == "pet" then
        ok, res, permanent, noStock = mailPet(username, w.pet_name, w.pt, w.sh)
      else
        ok, res, permanent, noStock = mailGems(username, w.amount)
      end
      if ok then
        State.paid[id] = HttpService:GenerateGUID(false)
        saveState()
        log("WITHDRAW", ("PAID %s -> @%s %s"):format(id, username,
          w.type == "pet" and tostring(w.pet_name) or (tostring(w.amount) .. " gems")))
        flushPaid()
      else
        permanent = permanent or isPermanentSendError(res)
        wlog("WITHDRAW", ("FAILED %s -> @%s: %s (permanent=%s)"):format(id, username, tostring(res), tostring(permanent)))
        reportFailed(id, res, permanent, noStock)
      end
      task.wait(WITHDRAWAL_DELAY)
    end
  end
end

--=========================  trading  =========================
local TC, Mirror = nil, { on = false, state = nil, at = 0 }
local IS_SOLARA = false
pcall(function()
  if typeof(identifyexecutor) == "function" then
    IS_SOLARA = tostring(identifyexecutor()):lower():find("solara") ~= nil
  end
end)

local function gameRequire(mod)
  local req = require
  pcall(function()
    if typeof(getrenv) == "function" then
      local env = getrenv()
      if type(env) == "table" and typeof(env.require) == "function" then req = env.require end
    end
  end)
  return req(mod)
end

local function findTCInGC()
  if typeof(getgc) ~= "function" then return nil, "getgc not available" end
  local best, bestScore = nil, 0
  pcall(function()
    for _, v in ipairs(getgc(true)) do
      if type(v) == "table" then
        local score = 0
        if typeof(rawget(v, "GetState")) == "function" then score = score + 4 end
        if typeof(rawget(v, "Decline")) == "function" then score = score + 2 end
        if typeof(rawget(v, "SetItem")) == "function" or typeof(rawget(v, "SetReady")) == "function" then score = score + 2 end
        if typeof(rawget(v, "Request")) == "function" or typeof(rawget(v, "GetAllRequests")) == "function" then score = score + 1 end
        if score >= 6 and score > bestScore then best, bestScore = v, score end
      end
    end
  end)
  if best then return best, "getgc" end
  return nil, "not in memory yet (open a trade once)"
end

local function findTCByRequire()
  local mod = RS:FindFirstChild("Library") and RS.Library:FindFirstChild("Client") and RS.Library.Client:FindFirstChild("TradingCmds")
  if not mod then return nil, "TradingCmds module missing" end
  local ok, m = pcall(function() return gameRequire(mod) end)
  if not ok then ok, m = pcall(function() return require(mod) end) end
  if ok and type(m) == "table" then return m, "require" end
  return nil, "require failed"
end

local lastEnsure = -99
local function ensureTC()
  if TC then return true end
  if os.clock() - lastEnsure < 5 then return false end
  lastEnsure = os.clock()
  local m, info
  if IS_SOLARA then
    m, info = findTCInGC()
    if not m then m, info = findTCByRequire() end
  else
    m, info = findTCByRequire()
    if not m then m, info = findTCInGC() end
  end
  if m and typeof(m.GetState) == "function" then
    TC = m
    local names = {}
    for k, v in pairs(m) do
      if typeof(v) == "function" then table.insert(names, tostring(k)) end
    end
    table.sort(names)
    log("TRADE", "TradingCmds ready via " .. tostring(info) .. " (" .. table.concat(names, ","):sub(1, 120) .. ")")
    return true
  end
  return false, info
end

local function getState()
  if TC and typeof(TC.GetState) == "function" then
    local ok, s = pcall(TC.GetState)
    if ok and type(s) == "table" and not s._destroyed and s._id ~= nil then return s end
    return nil
  end
  if Mirror.on then
    local s = Mirror.state
    if type(s) == "table" and not s._destroyed and s._id ~= nil then
      if os.clock() - Mirror.at > 300 then Mirror.state = nil return nil end
      return s
    end
  end
  return nil
end

local function myIndex(st)
  for i = 1, 2 do
    if st._players and st._players[i] == LP then return i end
  end
end

local function copyTbl(t, seen, depth)
  if type(t) ~= "table" then return t end
  seen = seen or {}
  depth = depth or 0
  if seen[t] or depth > 8 then return t end
  local c = {}
  seen[t] = c
  for k, v in pairs(t) do c[k] = copyTbl(v, seen, depth + 1) end
  return c
end

local function findStateIn(v, depth, seen)
  if type(v) ~= "table" then return nil end
  depth = depth or 0
  seen = seen or {}
  if seen[v] or depth > 3 then return nil end
  seen[v] = true
  if rawget(v, "_id") ~= nil and type(rawget(v, "_players")) == "table" and type(rawget(v, "_items")) == "table" then
    return v
  end
  for _, x in pairs(v) do
    local r = findStateIn(x, depth + 1, seen)
    if r then return r end
  end
end

local function startMirror()
  if Mirror.on then return end
  local hooked = {}
  local TERMINAL = { "declin", "cancel", "finish", "complet", "destroy", "closed", "ended" }
  local ok = pcall(function()
    local network = RS:WaitForChild("Network", 10)
    local function hook(r)
      if hooked[r] or not r:IsA("RemoteEvent") or not r.Name:lower():find("trad") then return end
      hooked[r] = true
      r.OnClientEvent:Connect(function(...)
        local args = table.pack(...)
        local found
        for i = 1, args.n do
          found = found or findStateIn(args[i])
        end
        if found then
          Mirror.state = copyTbl(found)
          Mirror.at = os.clock()
        end
        local lname = r.Name:lower()
        for _, w in ipairs(TERMINAL) do
          if lname:find(w, 1, true) then Mirror.state = nil break end
        end
      end)
    end
    for _, r in ipairs(network:GetChildren()) do hook(r) end
    network.ChildAdded:Connect(hook)
  end)
  Mirror.on = ok
  if ok then log("TRADE", "event mirror on (TradingCmds not reachable, watching trade events instead)") end
end

local function norm(d)
  if type(d) ~= "table" then return {} end
  local inner = d
  if d.id == nil then
    for _, k in ipairs({ "_data", "data", "Data", "item", "Item", "_item" }) do
      if type(d[k]) == "table" and d[k].id ~= nil then inner = d[k] break end
    end
    if inner == d then
      for _, v in pairs(d) do
        if type(v) == "table" and v.id ~= nil then inner = v break end
      end
    end
  end
  local r = {}
  for k, v in pairs(inner) do r[k] = v end
  if r._am == nil then r._am = d._am or d.Amount or d.amount or d._amount end
  return r
end

local function listItems(st, idx)
  local out = {}
  local bag = st._items and st._items[idx] or {}
  for class, t in pairs(bag) do
    if type(t) == "table" then
      for uid, d in pairs(t) do
        table.insert(out, { class = class, uid = uid, data = norm(d), raw = d })
      end
    end
  end
  return out
end

local function evalTheirs(items)
  local gems, pets = 0, {}
  for _, it in ipairs(items) do
    local d = it.data
    if it.class == "Currency" and d.id == "Diamonds" then
      gems = gems + (tonumber(d._am) or 0)
    elseif it.class == "Pet" and d.id then
      local base, pt, sh = splitVariant(tostring(d.id), d.pt, d.sh)
      local canonical = knownPets[base:lower()]
      if not canonical then
        return nil, ("%s is not in the site catalogue"):format(tostring(d.id))
      end
      if not priceable(base, pt, sh) then
        return nil, ("cannot price %s %s (that variant is not in the catalogue)"):format(variantOf(pt, sh), base)
      end
      local times = math.max(1, tonumber(d._am) or 1)
      for _ = 1, times do table.insert(pets, canonical) end
    else
      return nil, ("unrecognised item %s:%s"):format(tostring(it.class), tostring(d.id))
    end
  end
  return { gems = gems, pets = pets }
end

local function fetchWithdrawalsFor(player)
  local d = api("GET", "/api/bot/withdrawals?bot=" .. HttpService:UrlEncode(BOT_NAME), nil, 2)
  if not d or type(d.withdrawals) ~= "table" then return {} end
  local out = {}
  local uname = cleanName(player.Name):lower()
  for _, w in ipairs(d.withdrawals) do
    local wid = tostring(w.id or "")
    local mine = cleanName(w.username):lower() == uname
      or (w.roblox_id ~= nil and tostring(w.roblox_id) == tostring(player.UserId))
    if mine and wid ~= "" and not State.paid[wid] then table.insert(out, w) end
  end
  return out
end

local function buildPlan(wds)
  local plan = { items = {}, wids = {}, pets = {}, gems = 0 }
  local key, have = currencyKey()
  local used = {}
  for _, w in ipairs(wds) do
    if #plan.wids >= MAX_ITEMS_OUT then break end
    local wid = tostring(w.id)
    if w.type == "pet" then
      local uid = findPetUid(w.pet_name, w.pt, w.sh, used)
      if uid then
        used[uid] = true
        table.insert(plan.items, { class = "Pet", uid = uid, amount = 1 })
        table.insert(plan.wids, wid)
        local baseName = splitVariant(w.pet_name, w.pt, w.sh)
        table.insert(plan.pets, baseName)
      else
        wlog("TRADE", ("no %s (%s) in stock for %s (skipped)"):format(tostring(w.pet_name), variantOf(w.pt, w.sh), wid))
      end
    else
      local amt = parseAmount(w.amount)
      if amt and amt > 0 and key and have >= plan.gems + amt then
        plan.gems = plan.gems + math.floor(amt)
        table.insert(plan.wids, wid)
      else
        wlog("TRADE", ("not enough gems for %s (needs %s, bot has %s)"):format(wid, tostring(amt), tostring(have)))
      end
    end
  end
  if plan.gems > 0 then table.insert(plan.items, { class = "Currency", uid = key, amount = plan.gems }) end
  return plan
end

local function mineMatches(st, me, plan)
  local expect = {}
  for _, it in ipairs(plan.items) do
    if it.class == "Pet" then expect[it.uid] = true end
  end
  local seen, gems = 0, 0
  for _, it in ipairs(listItems(st, me)) do
    if it.class == "Pet" and expect[it.uid] then
      seen = seen + 1
    elseif it.class == "Currency" and it.data.id == "Diamonds" then
      gems = gems + (tonumber(it.data._am) or 0)
    else
      return false
    end
  end
  return seen == countKeys(expect) and gems == plan.gems
end

local pref = {}
local function tryCalls(label, verify, fns)
  local order = {}
  if pref[label] then table.insert(order, pref[label]) end
  for i = 1, #fns do
    if i ~= pref[label] then table.insert(order, i) end
  end
  for _, i in ipairs(order) do
    local ok, r1 = pcall(fns[i])
    if ok then
      if not verify or verify() then
        pref[label] = i
        return true, r1
      end
    end
  end
  return false
end

cur, lastTrade = nil, nil
local declined, reqCooldown, pendingReq = {}, {}, {}

local function declineTrade(reason)
  wlog("TRADE", "declining: " .. tostring(reason))
  local id = cur and cur.id
  if id then declined[id] = os.clock() end
  tryCalls("decline", function() return getState() == nil end, {
    function() return TC.Decline() end,
    function() return netRemote("Server: Trading: Decline"):InvokeServer(id) end,
    function() return netRemote("Server: Trading: Decline"):InvokeServer() end,
  })
  if cur then lastTrade = cur end
  cur = nil
end

local function setFlag(kind, v)
  local fn = TC and TC["Set" .. kind]
  local field = (kind == "Ready") and "_ready" or "_confirmed"
  return tryCalls("set" .. kind, function()
    local s = getState()
    local me = s and myIndex(s)
    return s ~= nil and me ~= nil and s[field] and s[field][me] == v
  end, {
    function() return fn(v) end,
    function() return netRemote("Server: Trading: Set " .. kind):InvokeServer(v) end,
    function() return netRemote("Server: Trading: Set " .. kind):InvokeServer(cur and cur.id, v) end,
  })
end

local function addItem(it)
  return tryCalls("setItem", function()
    local s = getState()
    local me = s and myIndex(s)
    if not me then return false end
    local bag = s._items[me] and s._items[me][it.class]
    return bag ~= nil and bag[it.uid] ~= nil
  end, {
    function() return TC.SetItem(it.class, it.uid, it.amount) end,
    function() return netRemote("Server: Trading: Set Item"):InvokeServer(cur.id, it.class, it.uid, it.amount) end,
    function() return netRemote("Server: Trading: Set Item"):InvokeServer(it.class, it.uid, it.amount) end,
  })
end

local function nameOf(x)
  if typeof(x) == "Instance" then return x.Name end
  return tostring(x)
end

local function acceptRequests()
  local cands = {}
  if TC and typeof(TC.GetAllRequests) == "function" then
    local ok, reqs = pcall(TC.GetAllRequests)
    if ok and type(reqs) == "table" then
      for from, tos in pairs(reqs) do
        if type(tos) == "table" then
          for to in pairs(tos) do
            if to == LP or nameOf(to) == BOT_NAME then cands[nameOf(from)] = from end
          end
        end
      end
    end
  end
  for name, pl in pairs(pendingReq) do
    cands[name] = pl
    pendingReq[name] = nil
  end
  for fromName, from in pairs(cands) do
    local p = (typeof(from) == "Instance" and from) or Players:FindFirstChild(fromName)
    if p and (os.clock() - (reqCooldown[fromName] or -99)) > 10 then
      reqCooldown[fromName] = os.clock()
      log("TRADE", "request from @" .. tostring(fromName) .. " -> accepting")
      local okA = tryCalls("accept", function() return getState() ~= nil end, {
        function() return TC.Request(p) end,
        function() return netRemote("Server: Trading: Request"):InvokeServer(p) end,
        function() return TC.Request(p, true) end,
      })
      if not okA then wlog("TRADE", "could not accept the request from @" .. tostring(fromName)) end
      return
    end
  end
end

pcall(function()
  local ev = netRemote("Trading: Request")
  if ev then
    ev.OnClientEvent:Connect(function(from, to)
      if to == LP and typeof(from) == "Instance" then pendingReq[from.Name] = from end
    end)
  end
end)

local handled = {}
local function onHistory(h)
  if type(h) ~= "table" then return end
  local key = tostring(h.Timestamp) .. "-" .. tostring(h.OtherUserId)
  if handled[key] then return end
  handled[key] = true
  local t = cur or lastTrade

  local function bagOf(bag)
    local pets, gems = {}, 0
    for class, items in pairs(type(bag) == "table" and bag or {}) do
      for _, d in pairs(items) do
        local n = norm(d)
        if class == "Pet" and n.id then
          local base, pt, sh = splitVariant(tostring(n.id), n.pt, n.sh)
          for _ = 1, math.max(1, tonumber(n._am) or 1) do
            table.insert(pets, { name = base, pt = pt, sh = sh })
          end
        elseif class == "Currency" and n.id == "Diamonds" then
          gems = gems + (tonumber(n._am) or 0)
        end
      end
    end
    return pets, gems
  end

  -- 1) did this trade pay a withdrawal?
  local gPets, gGems = bagOf(h.Given)
  if t and t.plan and #t.plan.wids > 0 then
    local want = {}
    for _, p in ipairs(t.plan.pets) do table.insert(want, p) end
    table.sort(want)
    local got = {}
    for _, p in ipairs(gPets) do table.insert(got, canonicalPet(p.name)) end
    table.sort(got)
    if table.concat(want, "|") == table.concat(got, "|") and gGems == t.plan.gems then
      for _, wid in ipairs(t.plan.wids) do State.paid[wid] = HttpService:GenerateGUID(false) end
      saveState()
      log("TRADE", ("PAID %d withdrawal(s) to @%s"):format(#t.plan.wids, tostring(t.other and t.other.Name)))
      flushPaid()
    else
      wlog("TRADE", ("REVIEW: gave %d pets / %d gems but planned %d pets / %d gems (ids %s)"):format(
        #got, gGems, #want, t.plan.gems, table.concat(t.plan.wids, ",")))
    end
  end

  -- 2) what the player deposited
  local rPets, rGems = bagOf(h.Received)
  if #rPets > 0 or rGems > 0 then
    local uname = (t and t.other and t.other.Name) or nil
    if not uname then uname = idToUsername(h.OtherUserId) end
    local base = "trade-" .. tostring(h.Timestamp) .. "-" .. tostring(h.OtherUserId)
    if rGems > 0 then
      addDeposit({
        uuid = base .. "-g",
        roblox_id = tostring(h.OtherUserId),
        username = tostring(uname or ""),
        qty = math.floor(rGems),
        source = "trade",
      })
    end
    for i, p in ipairs(rPets) do
      addDeposit({
        uuid = base .. "-p" .. i,
        roblox_id = tostring(h.OtherUserId),
        username = tostring(uname or ""),
        pet = canonicalPet(p.name),
        variant = variantOf(p.pt, p.sh),
        pt = p.pt,
        sh = p.sh and 1 or 0,
        qty = 0,
        source = "trade",
      })
    end
    log("TRADE", ("received from @%s: %s gems, %d pet(s) -> reporting"):format(tostring(uname), tostring(rGems), #rPets))
    flushDeposits()
  end
end

pcall(function()
  local ev = netRemote("Trading: Add History")
  if ev then
    ev.OnClientEvent:Connect(function(h)
      local ok, e = pcall(onHistory, h)
      if not ok then wlog("TRADE", "history handler crashed: " .. tostring(e)) end
    end)
  end
end)

local function tickTrade()
  if ROLE == "deposit" and WITHDRAW_VIA == "trade" then
    -- deposit-only bots still accept trades, they just never add items
  end
  local st = getState()
  if not st then
    if cur then lastTrade = cur cur = nil end
    acceptRequests()
    return
  end
  local me = myIndex(st)
  if not me then return end
  local oth = 3 - me

  local dAt = declined[st._id]
  if dAt then
    if os.clock() - dAt > 3 then
      cur = { id = st._id }
      declineTrade("retry decline")
    end
    return
  end

  if not cur or cur.id ~= st._id then
    local other = st._players[oth]
    cur = { id = st._id, other = other, startedAt = os.clock() }
    log("TRADE", ("trade #%s with @%s started"):format(tostring(st._id), tostring(other and other.Name)))
    local wds = {}
    if ROLE ~= "deposit" and WITHDRAW_VIA ~= "mailbox" and other then wds = fetchWithdrawalsFor(other) end
    cur.plan = buildPlan(wds)
    if #cur.plan.items > 0 then
      log("TRADE", ("adding %d item(s) for %d withdrawal(s)"):format(#cur.plan.items, #cur.plan.wids))
      for _, it in ipairs(cur.plan.items) do
        if not addItem(it) then
          declineTrade("could not add " .. tostring(it.class) .. " to the trade")
          return
        end
        task.wait(0.4)
      end
    end
    st = getState()
    if not st then return end
  end

  if st._executing then return end
  if os.clock() - cur.startedAt > TRADE_TIMEOUT then declineTrade("timeout") return end

  local theirs = listItems(st, oth)
  local ev, why = evalTheirs(theirs)
  if not ev then declineTrade(why) return end
  if not mineMatches(st, me, cur.plan) then declineTrade("my side no longer matches the plan") return end

  local nothing = (#cur.plan.items == 0 and #theirs == 0)
  local theirReady, theirConf = st._ready[oth], st._confirmed[oth]
  local myReady, myConf = st._ready[me], st._confirmed[me]

  if myReady and cur.readySig and st._counter ~= cur.readySig then
    declineTrade("the trade changed after I readied")
    return
  end

  if theirReady and not myReady and not nothing then
    if setFlag("Ready", true) then
      local s2 = getState()
      cur.readySig = s2 and s2._counter or st._counter
      log("TRADE", "ready (player readied)")
    else
      declineTrade("could not set ready")
    end
  elseif myReady and theirReady and theirConf and not myConf then
    if cur.readySig ~= st._counter then
      declineTrade("the trade changed before confirm")
      return
    end
    State.inflight = { id = cur.id, wids = cur.plan.wids, gems = cur.plan.gems }
    saveState()
    if setFlag("Confirmed", true) then
      log("TRADE", "confirmed (player confirmed)")
    else
      declineTrade("could not confirm")
    end
  end
end

--=========================  threads  =========================
task.spawn(function()
  task.wait(3)
  while true do
    if #RemoteQ > 0 then
      local batch = RemoteQ
      RemoteQ = {}
      local resp = apiOnce("POST", "/api/bot/log", { bot = BOT_NAME, lines = batch })
      if not resp then
        for i = #batch, 1, -1 do table.insert(RemoteQ, 1, batch[i]) end
        while #RemoteQ > 100 do table.remove(RemoteQ, 1) end
      end
    end
    task.wait(8)
  end
end)

task.spawn(function()
  task.wait(2)
  while true do
    local gems = currentGems()
    local transport = WITHDRAW_VIA
    local r = apiOnce("POST", "/api/bot/heartbeat", {
      bot = BOT_NAME,
      gems = gems,
      version = VERSION,
      stage = STAGE,
      role = ROLE,
      transport = transport,
    })
    if not r then screen("! heartbeat failed (site unreachable?)") end
    task.wait(HEARTBEAT_EVERY)
  end
end)

task.spawn(function()
  task.wait(15)
  while true do
    if ROLE ~= "withdraw" then
      local ok, err = pcall(claimMailboxDeposits)
      if not ok then wlog("DEPOSIT", "mailbox pass crashed: " .. tostring(err)) end
    end
    task.wait(MAILBOX_EVERY)
  end
end)

task.spawn(function()
  task.wait(20)
  while true do
    if ROLE ~= "deposit" then
      local ok, err = pcall(payByMailbox)
      if not ok then wlog("WITHDRAW", "payout pass crashed: " .. tostring(err)) end
    end
    task.wait(WITHDRAW_EVERY)
  end
end)

--=========================  main  =========================
local function selfTest()
  local ex = "unknown"
  pcall(function()
    if typeof(identifyexecutor) == "function" then ex = tostring(identifyexecutor()) end
  end)
  local save = GetSave()
  local key, gems = currencyKey()
  log("SELFTEST", ("bot=%s executor=%s save=%s currencyKey=%s gems=%s pets=%d"):format(
    BOT_NAME, ex, tostring(save ~= nil), tostring(key), tostring(gems), countKeys(petsInventory())))
  if not save then
    wlog("SELFTEST", "could not read the game save: stay in PS99 and wait for the game to load")
  end
  local send = netRemote("Mailbox: Send")
  local claim = netRemote("Mailbox: Claim")
  if not send or not claim then
    wlog("SELFTEST", "mailbox remotes not found (Mailbox: Send / Mailbox: Claim)")
  end
  local ver = api("GET", "/api/version", nil, 2)
  if ver then
    log("SELFTEST", "site reachable, version " .. tostring(ver.version))
  else
    wlog("SELFTEST", "site not reachable from this executor (requests blocked?)")
  end
end

local function main()
  setStage("loading")
  loadState()
  if not game:IsLoaded() then game.Loaded:Wait() end
  task.wait(5)
  loadCatalogue(true)
  selfTest()
  if State.inflight then
    wlog("STATE", "last run stopped mid-trade, ids: " .. table.concat(State.inflight.wids or {}, ","))
    State.inflight = nil
    saveState()
  end
  local ok, info = ensureTC()
  if not ok then
    startMirror()
    wlog("TRADE", "TradingCmds not reachable: " .. tostring(info) .. " (mirror mode)")
  end
  setStage(TC and "running" or "running-mirror")
  log("READY", ("role=%s transport=%s | join %s"):format(ROLE, WITHDRAW_VIA, GAME_LINK))
  local lastFlush = 0
  while true do
    GENV.__BLOXY_BOT_STAMP = os.clock()
    if not TC then pcall(ensureTC) end
    local okTick, err = pcall(tickTrade)
    if not okTick then wlog("TRADE", "tick crashed: " .. tostring(err)) end
    if os.clock() - lastFlush > 30 then
      pcall(flushPaid)
      pcall(flushDeposits)
      lastFlush = os.clock()
    end
    task.wait(0.5)
  end
end

local okMain, errMain = xpcall(main, function(e) return tostring(e) .. "\n" .. tostring(debug.traceback()) end)
if not okMain then
  setStage("crashed")
  wlog("FATAL", tostring(errMain):sub(1, 300))
  while true do task.wait(5) end
end
