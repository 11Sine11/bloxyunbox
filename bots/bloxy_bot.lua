--[[
	BloxyTurn deposit + withdraw bot  (PS99)  v1.2
	------------------------------------------------------------------
	One script, both transports, both directions:

	  DEPOSITS   trade  -> items the user puts in the trade are credited
	             mailbox -> gifts the user mails the bot are claimed + credited
	  WITHDRAWALS trade  -> when the user opens a trade, the bot adds their pending items
	             mailbox -> the bot mails the payout to the user

	The bot never prices anything itself: it reports what it received (pet id, pt, sh,
	diamonds) and the site credits Cosmic Values. That keeps the economy in one place.

	Run it on the bot account (executor -> paste -> execute).
	Every account runs the SAME file; only the CONFIG block changes.

	v1.2 (crash fix): this script no longer walks the game's memory. v1.1 called
	getgc(true) and then called every table's Get() to hunt for the save module; on
	Volcano that froze and closed Roblox. Now the save is found by shape, only when
	ALLOW_GC_SCAN is turned on, in slices that yield, and never by calling anything.
	The log panel lives in PlayerGui, the first save read runs in its own thread so a
	slow require cannot stall the bot, and a watchdog reports stalls instead of dying.
--]]

print("BLOXYTURN BOT STARTING")

-- =====================================================================
-- CONFIG  (edit these three, everything else has a sane default)
-- =====================================================================
local API_BASE = "https://bloxyturn.bloxyturn.workers.dev"  -- your site (the Worker serves the bot API)
local API_KEY  = "CHANGE_ME_TO_YOUR_BOT_KEY"        -- must equal the BOT_API_KEY Worker secret
local BOT_NAME = (game:GetService("Players").LocalPlayer and game:GetService("Players").LocalPlayer.Name) or "BloxyBot1"

local VERSION        = "bloxy-1.2"
local ROLE           = "both"     -- "both" | "deposit" | "withdraw"
local WITHDRAW_VIA   = "both"     -- "trade" | "mailbox" | "both"  (what this account may deliver)
local MAIL_TITLE     = "BloxyTurn - Withdrawal"
local MAX_ITEMS_OUT  = 10         -- items per trade
local TRADE_TIMEOUT  = 60         -- a trade the player never readies is cancelled after this
local HEARTBEAT_EVERY  = 20
local WITHDRAW_EVERY   = 15
local DEPOSIT_EVERY    = 30
local CLAIM_DELAY      = 2
local WITHDRAWAL_DELAY = 2.5
local STATE_FILE       = "bloxy_bot_state.json"
local GEM_CAP          = 1000000000000  -- 1T: from here the bot reports "inventory full"
local DEBUG_TRADE      = false    -- log every item the trade state exposes
local DEBUG_MAIL       = false    -- log every text label found in each mail
local ALLOW_GC_SCAN    = false    -- memory scan for the save/trade modules. KEEP FALSE on mobile:
                                  -- getgc() is what closed Roblox on Volcano. Turn on only to
                                  -- debug on a desktop executor, and it stays sliced + call-free.
local GC_SCAN_MAX      = 40000    -- how many memory entries a scan may look at (when enabled)
local SHOW_PANEL       = true     -- on-screen log panel (PlayerGui, safe on mobile)

-- =====================================================================
-- Services / single-instance guard
-- =====================================================================
local Players   = game:GetService("Players")
local RS        = game:GetService("ReplicatedStorage")
local HttpService = game:GetService("HttpService")
local LP        = Players.LocalPlayer

local GENV = (typeof(getgenv) == "function" and getgenv()) or _G
if GENV.__BLOXY_BOT_STAMP and os.clock() - GENV.__BLOXY_BOT_STAMP < 30 then
	print("[BOT] another copy is already running - this one exits")
	return
end
GENV.__BLOXY_BOT_STAMP = os.clock()

-- =====================================================================
-- On-screen panel + log  (every line also goes to the site's /admin console)
-- =====================================================================
local panelLines, panelLabel = {}, nil
if SHOW_PANEL then pcall(function()
	local gui = Instance.new("ScreenGui")
	gui.Name = "BloxyBot"
	gui.ResetOnSpawn = false
	gui.DisplayOrder = 999
	-- PlayerGui first: writing into CoreGui is what makes some mobile clients unhappy
	local holder = (LP and LP:FindFirstChild("PlayerGui")) or (typeof(gethui) == "function" and gethui()) or nil
	if not holder then return end
	gui.Parent = holder
	local f = Instance.new("Frame")
	f.Size = UDim2.new(0.92, 0, 0.30, 0)
	f.Position = UDim2.new(0.04, 0, 0.02, 0)
	f.BackgroundColor3 = Color3.fromRGB(10, 6, 37)
	f.BackgroundTransparency = 0.15
	f.Parent = gui
	panelLabel = Instance.new("TextLabel")
	panelLabel.Size = UDim2.new(1, -12, 1, -12)
	panelLabel.Position = UDim2.new(0, 6, 0, 6)
	panelLabel.BackgroundTransparency = 1
	panelLabel.TextColor3 = Color3.fromRGB(234, 245, 248)
	panelLabel.TextXAlignment = Enum.TextXAlignment.Left
	panelLabel.TextYAlignment = Enum.TextYAlignment.Top
	panelLabel.TextWrapped = true
	panelLabel.TextSize = 13
	panelLabel.Font = Enum.Font.Code
	panelLabel.Text = ""
	panelLabel.Parent = f
end) end

local function screen(s)
	table.insert(panelLines, tostring(s):sub(1, 150))
	while #panelLines > 14 do table.remove(panelLines, 1) end
	if panelLabel then pcall(function() panelLabel.Text = table.concat(panelLines, "\n") end) end
end

local STAGE = "boot"
local function setStage(s) STAGE = s screen("-> " .. s) end

local RemoteQ, lastSent = {}, {}
local function queueRemote(level, tag, msg)
	msg = tostring(msg):sub(1, 400)
	local key = tag .. "|" .. msg
	if lastSent[key] and os.clock() - lastSent[key] < 300 then return end
	lastSent[key] = os.clock()
	table.insert(RemoteQ, { level = level, tag = tag, msg = msg })
	while #RemoteQ > 100 do table.remove(RemoteQ, 1) end
end
local function log(tag, msg) print(("[%s] %s"):format(tag, tostring(msg))) screen(tag .. " " .. tostring(msg)) queueRemote("info", tag, msg) end
local function wlog(tag, msg) warn(("[%s] %s"):format(tag, tostring(msg))) screen("! " .. tag .. " " .. tostring(msg)) queueRemote("warn", tag, msg) end
local function dlog(msg) if DEBUG_TRADE then log("TRADEDBG", msg) end end
local function countKeys(t) local n = 0 for _ in pairs(t) do n += 1 end return n end

-- =====================================================================
-- HTTP (executor-agnostic, with retries)
-- =====================================================================
local httpFns = {}
local function addHttp(f) if typeof(f) == "function" then table.insert(httpFns, f) end end
addHttp(request); addHttp(http_request)
if typeof(syn) == "table" then addHttp(syn.request) end
if typeof(http) == "table" then addHttp(http.request) end
if typeof(fluxus) == "table" then addHttp(fluxus.request) end

local function do_request(req)
	local lastErr
	for _, fn in ipairs(httpFns) do
		local ok, r = pcall(fn, req)
		if ok and type(r) == "table" then return r end
		lastErr = r
	end
	return { Success = false, StatusCode = 0, Body = "no working HTTP function: " .. tostring(lastErr) }
end

local function apiOnce(method, path, bodyTable)
	local headers = { ["X-Bot-Key"] = API_KEY, ["X-Bot-Name"] = BOT_NAME }
	local body
	if bodyTable ~= nil then
		local okE, enc = pcall(function() return HttpService:JSONEncode(bodyTable) end)
		if not okE then return nil, "JSONEncode failed: " .. tostring(enc), 0 end
		body = enc
		headers["Content-Type"] = "application/json"
	end
	local ok, res = pcall(do_request, { Url = API_BASE .. path, Method = method, Headers = headers, Body = body })
	if not ok or type(res) ~= "table" then return nil, "request error: " .. tostring(res), 0 end
	local code = tonumber(res.StatusCode or res.status or 0) or 0
	local success = res.Success
	if success == nil then success = code >= 200 and code < 300 end
	local raw = res.Body or res.body or ""
	if not success then return nil, ("HTTP %s: %s"):format(tostring(code), tostring(raw):sub(0, 300)), code end
	if raw == "" then return {}, nil, code end
	local okd, dec = pcall(function() return HttpService:JSONDecode(raw) end)
	if not okd then return nil, "JSON decode failed: " .. tostring(raw):sub(0, 200), code end
	return dec, nil, code
end

local function api(method, path, body, tries)
	local lastErr
	for i = 1, tries or 3 do
		local d, err, code = apiOnce(method, path, body)
		if d then return d end
		lastErr = err
		if code == 401 or code == 403 then return nil, err end -- bad key, retrying will not help
		task.wait(1.5 * i)
	end
	return nil, lastErr
end

-- =====================================================================
-- Persistent state (survives rejoin / crash)
--   paid     : withdrawals already delivered but not yet acknowledged
--   deposits : items already taken in-game but not yet credited by the site
-- =====================================================================
local State = { paid = {}, deposits = {}, inflight = nil }
local function saveState()
	if typeof(writefile) == "function" then pcall(function() writefile(STATE_FILE, HttpService:JSONEncode(State)) end) end
end
local function loadState()
	if typeof(isfile) ~= "function" or typeof(readfile) ~= "function" then return end
	local ok, d = pcall(function() if isfile(STATE_FILE) then return HttpService:JSONDecode(readfile(STATE_FILE)) end end)
	if ok and type(d) == "table" then
		State.paid = d.paid or {}
		State.deposits = d.deposits or {}
		State.inflight = d.inflight
	end
end

-- =====================================================================
-- Save mirror: read the bot's own inventory even where require() is blocked
-- =====================================================================
local SaveMirror = { data = nil, started = false, names = {} }
local saveMod
local function looksLikeSave(t)
	if type(t) ~= "table" then return false end
	local inv = rawget(t, "Inventory")
	return type(inv) == "table" and type(rawget(inv, "Currency")) == "table"
end
local function findSave(v, depth)
	if type(v) ~= "table" then return nil end
	if looksLikeSave(v) then return v end
	depth = depth or 0
	if depth >= 2 then return nil end
	for _, x in pairs(v) do
		local r = findSave(x, depth + 1)
		if r then return r end
	end
	return nil
end
local function startSaveMirror()
	if SaveMirror.started then return end
	SaveMirror.started = true
	task.spawn(function()
		local net = RS:WaitForChild("Network", 10)
		if not net then return end
		local function consider(r)
			local n = r.Name:lower()
			if not (n:find("save", 1, true) or n:find("inventory", 1, true) or n:find("profile", 1, true)) then return end
			table.insert(SaveMirror.names, r.ClassName:sub(1, 1) .. ":" .. r.Name)
			if r:IsA("RemoteEvent") then
				r.OnClientEvent:Connect(function(...)
					for _, a in ipairs({ ... }) do
						local s = findSave(a)
						if s then SaveMirror.data = s end
					end
				end)
			elseif r:IsA("RemoteFunction") and n:find("get", 1, true) then
				local ok, res = pcall(function() return r:InvokeServer() end)
				local s = ok and findSave(res) or nil
				if s then SaveMirror.data = s end
			end
		end
		for _, r in ipairs(net:GetChildren()) do consider(r) end
		net.ChildAdded:Connect(consider)
	end)
end
-- Bounded, yielding, CALL-FREE memory peek: only looks for the shape of save data.
-- v1.1 called every table's Get() here, which is what took Volcano down.
local saveScanTries = 0
local function safeScanSave()
	if not ALLOW_GC_SCAN then return nil end
	if saveScanTries >= 3 then return nil end     -- stop hunting after 3 passes, mirror takes over
	saveScanTries = saveScanTries + 1
	if typeof(getgc) ~= "function" then return nil end
	local okList, list = pcall(function() return getgc(true) end)
	if not okList or type(list) ~= "table" then return nil end
	local cap = math.min(#list, GC_SCAN_MAX)
	for i = 1, cap do
		local v = list[i]
		if type(v) == "table" and looksLikeSave(v) then return v end
		if i % 500 == 0 then task.wait() end   -- never stall the client for more than a slice
	end
	return nil
end

local saveTrying = false
local function GetSave()
	if not saveMod then
		if saveTrying then error("save module still loading (first read is in progress)") end
		saveTrying = true
		local mod
		local function try(f)
			local ok, m = pcall(f)
			if ok and type(m) == "table" and typeof(m.Get) == "function" then mod = m return true end
			return false
		end
		local lib = RS:FindFirstChild("Library")
		local client = lib and lib:FindFirstChild("Client")
		local save = client and client:FindFirstChild("Save")
		if save then
			try(function() return getrenv().require(save) end)
			if not mod then try(function() return require(save) end) end
		end
		if not mod then
			local found = safeScanSave()
			if found then mod = found end
		end
		saveTrying = false
		saveMod = mod
	end
	if saveMod then
		if looksLikeSave(saveMod) then return saveMod end   -- shape match: it is the data itself
		local ok, d = pcall(saveMod.Get)
		if ok and looksLikeSave(d) then return d end
	end
	startSaveMirror()
	if SaveMirror.data then return SaveMirror.data end
	error("inventory not reachable (require/getgc blocked and no save event seen yet)")
end

local function diamondsKey()
	local ok, k, v = pcall(function()
		for key, c in pairs(GetSave().Inventory.Currency) do
			if c.id == "Diamonds" then return key, c._am or 0 end
		end
	end)
	if ok and k then return k, v end
	return nil, 0
end
local function currentGems()
	local _, amt = diamondsKey()
	return amt
end

-- =====================================================================
-- Pet catalogue from the site (name -> cosmic value, variant, icon)
-- =====================================================================
local knownPets, iconToPet, petsAt = {}, {}, 0
local function loadPets()
	if os.clock() - petsAt < 300 and next(knownPets) ~= nil then return end
	local d = api("GET", "/api/bot/rap", nil, 2)
	if not (d and type(d.pets) == "table" and #d.pets > 0) then d = api("GET", "/api/bot/pets", nil, 2) end
	if d and type(d.pets) == "table" then
		knownPets, iconToPet = {}, {}
		for _, p in ipairs(d.pets) do
			if p.name then
				knownPets[tostring(p.name):lower()] = tostring(p.name)
				if p.thumbnail_id and tostring(p.thumbnail_id) ~= "" then
					iconToPet[tostring(p.thumbnail_id)] = tostring(p.name)
				end
			end
		end
		petsAt = os.clock()
		log("PETS", ("catalogue loaded: %d pets"):format(countKeys(knownPets)))
	end
end

-- pt/sh -> Cosmic Values variant label used by the site
local function variantOf(pt, sh)
	pt = tonumber(pt) or 0
	local base = (pt == 1 and "Golden") or (pt == 2 and "Rainbow") or "Normal"
	if sh then
		if base == "Normal" then return "Shiny" end
		return "Shiny " .. base
	end
	return base
end

-- =====================================================================
-- Small helpers
-- =====================================================================
local function parseAmount(a)
	if typeof(a) == "number" then return a end
	if typeof(a) ~= "string" then return nil end
	local s = a:lower():gsub(",", ""):gsub("%s+", "")
	local n = tonumber(s)
	if n then return n end
	local num, suf = s:match("^([%d%.]+)(%a+)$")
	local mult = suf and ({ k = 1e3, m = 1e6, b = 1e9, t = 1e12 })[suf]
	if not (num and mult and tonumber(num)) then return nil end
	return math.floor(tonumber(num) * mult + 0.5)
end
local function cleanName(s) return (tostring(s or ""):gsub("^%s*", ""):gsub("%s*$", ""):gsub("^@", "")) end
local function usernameToUserId(u)
	u = cleanName(u)
	if u == "" then return nil, "empty username" end
	local ok, res = pcall(function() return Players:GetUserIdFromNameAsync(u) end)
	if not ok then return nil, tostring(res) end
	return res
end

-- =====================================================================
-- Trade engine
-- =====================================================================
local TC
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

local function findTradingCmdsInGC()
	if not ALLOW_GC_SCAN then return nil, "memory scan off (ALLOW_GC_SCAN=false)" end
	if typeof(getgc) ~= "function" then return nil, "getgc not available" end
	local best, bestScore = nil, 0
	local ok, err = pcall(function()
		local list = getgc(true)
		local cap = math.min(#list, GC_SCAN_MAX)
		for i = 1, cap do
			local v = list[i]
			if i % 500 == 0 then task.wait() end
			if type(v) == "table" then
				local score = 0
				if typeof(rawget(v, "GetState")) == "function" then score += 4 end
				if typeof(rawget(v, "Decline")) == "function" then score += 2 end
				if typeof(rawget(v, "SetItem")) == "function" or typeof(rawget(v, "SetReady")) == "function" then score += 2 end
				if typeof(rawget(v, "Request")) == "function" or typeof(rawget(v, "GetAllRequests")) == "function" then score += 1 end
				if score >= 6 and score > bestScore then best, bestScore = v, score end
			end
		end
	end)
	if not ok then return nil, "getgc error: " .. tostring(err) end
	if best then return best, ("getgc score=%d"):format(bestScore) end
	return nil, "not in memory yet - open the trade UI once"
end

local function tryRequireTradingCmds()
	local mod
	pcall(function()
		mod = RS:FindFirstChild("Library") and RS.Library:FindFirstChild("Client") and RS.Library.Client:FindFirstChild("TradingCmds")
	end)
	if not mod then return nil, "ModuleScript missing" end
	for _, fn in ipairs({ function() return gameRequire(mod) end, function() return require(mod) end }) do
		local ok, m = pcall(fn)
		if ok and type(m) == "table" then return m, "require" end
	end
	return nil, "require failed (normal on Solara)"
end

local lastEnsure = -99
local function ensureTradingCmds()
	if TC then return true end
	if os.clock() - lastEnsure < 5 then return false, "rate-limited" end
	lastEnsure = os.clock()
	local m, info
	if IS_SOLARA then
		m, info = findTradingCmdsInGC()
		if not m then m, info = tryRequireTradingCmds() end
	else
		m, info = tryRequireTradingCmds()
		if not m then m, info = findTradingCmdsInGC() end
	end
	if m and not (typeof(m.GetState) == "function" and (typeof(m.Decline) == "function" or typeof(m.SetReady) == "function")) then
		m, info = nil, "found a table but it is not TradingCmds"
	end
	if m then
		TC = m
		local keys = {}
		for k, v in pairs(TC) do if typeof(v) == "function" then table.insert(keys, tostring(k)) end end
		table.sort(keys)
		log("TRADE", "TradingCmds ready via " .. tostring(info) .. " funcs=" .. table.concat(keys, ","):sub(0, 140))
		return true
	end
	return false, info
end

local function net(name)
	local n = RS:FindFirstChild("Network")
	return n and n:FindFirstChild(name) or nil
end

-- Fallback: mirror the trade state from the game's own trade events (Solara, no getgc)
local Mirror = { state = nil, at = 0, on = false }
local function copyTbl(t, seen, depth)
	if type(t) ~= "table" then return t end
	seen = seen or {}; depth = depth or 0
	if seen[t] or depth > 8 then return t end
	local c = {}; seen[t] = c
	for k, v in pairs(t) do c[k] = copyTbl(v, seen, depth + 1) end
	return c
end
local function findStateIn(v, depth, seen)
	if type(v) ~= "table" then return nil end
	depth = depth or 0; seen = seen or {}
	if seen[v] or depth > 3 then return nil end
	seen[v] = true
	if rawget(v, "_id") ~= nil and type(rawget(v, "_players")) == "table" and type(rawget(v, "_items")) == "table" then return v end
	for _, x in pairs(v) do
		local r = findStateIn(x, depth + 1, seen)
		if r then return r end
	end
end
local TERMINAL = { "declin", "cancel", "finish", "complet", "destroy", "closed", "ended" }
local function startMirror()
	if Mirror.on then return end
	local ok = pcall(function()
		local network = RS:WaitForChild("Network", 10)
		for _, r in ipairs(network:GetChildren()) do
			if r:IsA("RemoteEvent") and r.Name:lower():find("trad") then
				r.OnClientEvent:Connect(function(...)
					local a = table.pack(...)
					local found
					for i = 1, a.n do found = found or findStateIn(a[i]) end
					if found then Mirror.state = copyTbl(found); Mirror.at = os.clock() end
					local lname = r.Name:lower()
					for _, w in ipairs(TERMINAL) do
						if lname:find(w, 1, true) then Mirror.state = nil break end
					end
				end)
			end
		end
	end)
	Mirror.on = ok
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
local function myIndex(st) for i = 1, 2 do if st._players and st._players[i] == LP then return i end end end

-- trade items may be wrapped; normalise to a flat {id=, _am=, pt=, sh=}
local function norm(d)
	if type(d) ~= "table" then return {} end
	local inner = d
	if d.id == nil then
		inner = nil
		for _, k in ipairs({ "_data", "data", "Data", "item", "Item", "_item" }) do
			if type(d[k]) == "table" and d[k].id ~= nil then inner = d[k] break end
		end
		if not inner then
			for _, v in pairs(d) do if type(v) == "table" and v.id ~= nil then inner = v break end end
		end
		inner = inner or d
	end
	local r = {}
	for k, v in pairs(inner) do r[k] = v end
	if r._am == nil then r._am = d._am or d.Amount or d.amount or d._amount end
	return r
end
local function listItems(st, idx)
	local res = {}
	local bag = st._items and st._items[idx] or {}
	for class, t in pairs(bag) do
		if type(t) == "table" then
			for uid, d in pairs(t) do table.insert(res, { class = class, uid = uid, data = norm(d), raw = d }) end
		end
	end
	return res
end
local function dumpDeep(t, depth, seen)
	depth = depth or 0; seen = seen or {}
	if typeof(t) == "Instance" then return "<" .. t.ClassName .. ":" .. t.Name .. ">" end
	if type(t) ~= "table" then return tostring(t) end
	if depth > 5 or seen[t] then return "{..}" end
	seen[t] = true
	local parts, n = {}, 0
	for k, v in pairs(t) do
		n += 1
		if n > 20 then table.insert(parts, "..") break end
		table.insert(parts, tostring(k) .. "=" .. dumpDeep(v, depth + 1, seen))
	end
	return "{" .. table.concat(parts, ",") .. "}"
end

-- What the other side offers. Returns {gems=, pets={{name,pt,sh}}} or nil, reason.
-- Unknown items are refused, so nothing is ever credited at a wrong value.
local function evalTheirs(items)
	local gems, pets = 0, {}
	for _, it in ipairs(items) do
		local d = it.data
		if it.class == "Currency" and d.id == "Diamonds" then
			gems += tonumber(d._am) or 0
		elseif it.class == "Pet" and d.id then
			local name = tostring(d.id)
			if not knownPets[name:lower()] then
				return nil, ("pet '%s' is not in the Cosmic catalogue - left uncredited"):format(name)
			end
			for _ = 1, math.max(1, tonumber(d._am) or 1) do
				table.insert(pets, { name = knownPets[name:lower()], pt = tonumber(d.pt) or 0, sh = d.sh and true or false })
			end
		else
			return nil, ("unrecognised item %s:%s raw=%s"):format(it.class, tostring(d.id), dumpDeep(it.raw):sub(0, 200))
		end
	end
	return { gems = gems, pets = pets }
end

-- =====================================================================
-- Withdrawals for a player
-- =====================================================================
local function fetchWithdrawals(onlyPlayer)
	local d = api("GET", "/api/bot/withdrawals?bot=" .. HttpService:UrlEncode(BOT_NAME), nil, 2)
	if not d or type(d.withdrawals) ~= "table" then return {} end
	local out = {}
	for _, w in ipairs(d.withdrawals) do
		local wid = tostring(w.id or "")
		if wid ~= "" and not State.paid[wid] then
			local okW = true
			if onlyPlayer then
				local uname = cleanName(onlyPlayer.Name):lower()
				okW = (cleanName(w.username):lower() == uname) or (w.roblox_id ~= nil and tostring(w.roblox_id) == tostring(onlyPlayer.UserId))
			end
			if okW and (w.transport == nil or WITHDRAW_VIA == "both" or w.transport == WITHDRAW_VIA) then
				table.insert(out, w)
			end
		end
	end
	return out
end

local function buildPlan(wds)
	local plan = { items = {}, wids = {}, pets = {}, gems = 0 }
	local dKey, dHave = diamondsKey()
	local used = {}
	for _, w in ipairs(wds) do
		if #plan.wids >= MAX_ITEMS_OUT then break end
		local wid = tostring(w.id)
		if (w.type or "gems") == "pet" then
			local name = tostring(w.pet_name or w.base_name or w.pet or "")
			local wantPt = tonumber(w.pt) or 0
			local wantSh = w.sh and true or false
			local low = name:lower()
			if low:match("^shiny ") then wantSh = true; name = name:gsub("^[Ss]hiny%s+", "") end
			if name:lower():match("^golden ") then wantPt = 1; name = name:gsub("^[Gg]olden%s+", "") end
			if name:lower():match("^rainbow ") then wantPt = 2; name = name:gsub("^[Rr]ainbow%s+", "") end
			local bestUid, bestScore = nil, -1
			local save = GetSave()
			for u, p in pairs(save.Inventory.Pet or {}) do
				if not used[u] and tostring(p.id) == name then
					local pt = tonumber(p.pt) or 0
					local sh = p.sh and true or false
					local score = 0
					if pt == wantPt then score += 2 end
					if sh == wantSh then score += 1 end
					if score > bestScore then bestUid, bestScore = u, score end
				end
			end
			if bestUid then
				used[bestUid] = true
				table.insert(plan.items, { class = "Pet", uid = bestUid, amount = 1 })
				table.insert(plan.wids, wid)
				table.insert(plan.pets, name)
			else
				wlog("WITHDRAW", ("no stock: '%s' (pt=%s sh=%s) for withdrawal %s - reported to site"):format(name, tostring(wantPt), tostring(wantSh), wid))
				api("POST", "/api/bot/failed", { withdrawals = { [wid] = { reason = "bot out of stock: " .. name, no_stock = true } } })
			end
		else
			local amt = parseAmount(w.amount)
			if amt and amt > 0 and dKey and (dHave or 0) >= plan.gems + amt then
				plan.gems += math.floor(amt)
				table.insert(plan.wids, wid)
			else
				wlog("WITHDRAW", ("not enough gems for withdrawal %s (needs %s, has %s) - reported to site"):format(wid, tostring(amt), tostring(dHave)))
				api("POST", "/api/bot/failed", { withdrawals = { [wid] = { reason = "bot out of gems", no_stock = true } } })
			end
		end
	end
	if plan.gems > 0 and dKey then table.insert(plan.items, { class = "Currency", uid = dKey, amount = plan.gems }) end
	return plan
end

-- my offer must still match the plan (nothing added or swapped behind our back)
local function mineMatches(st, me, plan)
	local expectPets, gems = {}, 0
	for _, it in ipairs(plan.items) do if it.class == "Pet" then expectPets[it.uid] = true end end
	local seen = 0
	for _, it in ipairs(listItems(st, me)) do
		if it.class == "Pet" and expectPets[it.uid] then seen += 1
		elseif it.class == "Currency" and it.data.id == "Diamonds" then gems += tonumber(it.data._am) or 0
		else return false end
	end
	return seen == countKeys(expectPets) and gems == plan.gems
end

-- =====================================================================
-- Trade actions (each tries the module call, then the remote variants)
-- =====================================================================
local pref = {}
local function tryCalls(labelName, verify, fns)
	for i = pref[labelName] and pref[labelName] or 1, #fns do
		local ok, r1, r2 = pcall(fns[i])
		dlog(("%s variant %d -> %s %s %s"):format(labelName, i, tostring(ok), tostring(r1):sub(0, 60), tostring(r2):sub(0, 60)))
		local t0 = os.clock()
		repeat
			task.wait(0.15)
			if verify() then pref[labelName] = i return true end
		until os.clock() - t0 > 1.5
	end
	return false
end

local cur, lastTrade = nil, nil
local declined, reqCooldown, pendingReq = {}, {}, {}

local function declineTrade(reason)
	wlog("TRADE", "DECLINING: " .. tostring(reason))
	local id = cur and cur.id
	if id then declined[id] = os.clock() end
	tryCalls("decline", function() return getState() == nil end, {
		function() return TC.Decline() end,
		function() return net("Server: Trading: Decline"):InvokeServer(id) end,
		function() return net("Server: Trading: Decline"):InvokeServer() end,
	})
	if cur then lastTrade = cur; cur = nil end
end

local function setFlag(kind, v)
	local fn = TC and TC["Set" .. kind]
	local remote = "Server: Trading: Set " .. kind
	local field = kind == "Ready" and "_ready" or "_confirmed"
	return tryCalls("set" .. kind, function()
		local s = getState()
		local me = s and myIndex(s)
		return s ~= nil and me ~= nil and s[field][me] == v
	end, {
		function() return fn(v) end,
		function() return net(remote):InvokeServer(v) end,
		function() return net(remote):InvokeServer(cur and cur.id, v) end,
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
		function() return net("Server: Trading: Set Item"):InvokeServer(cur.id, it.class, it.uid, it.amount) end,
		function() return net("Server: Trading: Set Item"):InvokeServer(it.class, it.uid, it.amount) end,
		function() return TC.SetItem(it.class, it.uid, it.amount, true) end,
	})
end

local function nameOf(x) if typeof(x) == "Instance" then return x.Name end return tostring(x) end
local function acceptRequests()
	local cands = {}
	local ok, reqs = false, nil
	if TC and typeof(TC.GetAllRequests) == "function" then ok, reqs = pcall(TC.GetAllRequests) end
	if ok and type(reqs) == "table" then
		for from, tos in pairs(reqs) do
			if type(tos) == "table" then
				for to in pairs(tos) do
					if to == LP or nameOf(to) == BOT_NAME then cands[nameOf(from)] = from end
				end
			end
		end
	end
	for name, pl in pairs(pendingReq) do cands[name] = pl; pendingReq[name] = nil end
	for fromName, from in pairs(cands) do
		local p = typeof(from) == "Instance" and from or Players:FindFirstChild(fromName)
		if p and os.clock() - (reqCooldown[fromName] or -99) > 10 then
			reqCooldown[fromName] = os.clock()
			log("TRADE", "request from @" .. fromName .. " -> accepting")
			local okA = tryCalls("accept", function() return getState() ~= nil end, {
				function() return TC.Request(p) end,
				function() return net("Server: Trading: Request"):InvokeServer(p) end,
				function() return TC.Request(p, true) end,
			})
			if not okA then wlog("TRADE", "could not accept request from @" .. fromName) end
			return
		end
	end
end
pcall(function()
	local ev = net("Trading: Request")
	if ev then
		ev.OnClientEvent:Connect(function(from, to)
			if to == LP and typeof(from) == "Instance" then pendingReq[from.Name] = from end
		end)
	end
end)

-- =====================================================================
-- Trade bookkeeping: what we gave (payouts) and what we got (deposits)
-- =====================================================================
local function flushPaid()
	if countKeys(State.paid) == 0 then return end
	local r, err = api("POST", "/api/bot/processed", { withdrawals = State.paid })
	if r then
		log("WITHDRAW", ("confirmed %d payout(s) with the site"):format(countKeys(State.paid)))
		State.paid = {}; saveState()
	else
		wlog("WITHDRAW", "could not confirm payouts yet (will retry, NOT re-paying): " .. tostring(err))
	end
end

local function flushDeposits()
	if countKeys(State.deposits) == 0 then return end
	local arr = {}
	for _, row in pairs(State.deposits) do table.insert(arr, row) end
	local r, err = api("POST", "/api/bot/deposit", { deposits = arr, bot = BOT_NAME })
	if not r then
		wlog("DEPOSIT", ("site unreachable, keeping %d claimed deposit(s) to retry: %s"):format(#arr, tostring(err)))
		return
	end
	local results = r.results or {}
	for uuid in pairs(State.deposits) do
		local res = results[uuid]
		if res == "credited" or res == "duplicate" or res == "pending" or res == "invalid" or res == "unknown_pet" then
			log("DEPOSIT", ("uuid=%s -> %s"):format(uuid, tostring(res)))
			State.deposits[uuid] = nil
		elseif res == "error" then
			wlog("DEPOSIT", ("uuid=%s server error, will retry"):format(uuid))
		else
			wlog("DEPOSIT", ("uuid=%s missing from response, will retry"):format(uuid))
		end
	end
	saveState()
end

local handled = {}
local function bagOf(b)
	local pets, gems = {}, 0
	for class, items in pairs(type(b) == "table" and b or {}) do
		for _, d in pairs(items) do
			local n = norm(d)
			if class == "Pet" then
				for _ = 1, math.max(1, tonumber(n._am) or 1) do
					table.insert(pets, { name = tostring(n.id), pt = tonumber(n.pt) or 0, sh = n.sh and true or false })
				end
			elseif class == "Currency" and n.id == "Diamonds" then
				gems += tonumber(n._am) or 0
			else
				wlog("TRADE", "unexpected item in history: " .. class .. ":" .. tostring(n.id))
			end
		end
	end
	return pets, gems
end

local function onHistory(h)
	if type(h) ~= "table" then return end
	local key = tostring(h.Timestamp) .. "-" .. tostring(h.OtherUserId)
	if handled[key] then return end
	handled[key] = true
	local t = cur or lastTrade

	-- 1) did we deliver the withdrawal we planned?
	local gPets, gGems = bagOf(h.Given)
	if t and t.plan and #t.plan.wids > 0 then
		local want = {}
		for _, n in ipairs(t.plan.pets) do table.insert(want, n) end
		table.sort(want)
		local got = {}
		for _, p in ipairs(gPets) do table.insert(got, p.name) end
		table.sort(got)
		if table.concat(want, "|") == table.concat(got, "|") and gGems == t.plan.gems then
			for _, wid in ipairs(t.plan.wids) do State.paid[wid] = HttpService:GenerateGUID(false) end
			State.inflight = nil; saveState()
			log("WITHDRAW", ("PAID %d withdrawal(s) to @%s"):format(#t.plan.wids, tostring(t.other and t.other.Name)))
			flushPaid()
		else
			wlog("WITHDRAW", ("REVIEW: given items do not match plan (gave %d pets / %s gems, planned %d pets / %s gems) wids=%s")
				:format(#gPets, tostring(gGems), #want, tostring(t.plan.gems), table.concat(t.plan.wids, ",")))
		end
	end

	-- 2) deposits we received in the trade
	local rPets, rGems = bagOf(h.Received)
	if #rPets > 0 or rGems > 0 then
		local uname = (t and t.other and t.other.Name) or nil
		if not uname then pcall(function() uname = Players:GetNameFromUserIdAsync(h.OtherUserId) end) end
		local base = "trade-" .. tostring(h.Timestamp) .. "-" .. tostring(h.OtherUserId)
		if rGems > 0 then
			State.deposits[base .. "-g"] = { uuid = base .. "-g", roblox_id = h.OtherUserId, username = uname or "", qty = math.floor(rGems), claimed = true, source = "trade" }
		end
		for i, p in ipairs(rPets) do
			local u = base .. "-p" .. i
			State.deposits[u] = { uuid = u, roblox_id = h.OtherUserId, username = uname or "", qty = 0,
				pet = p.name, pt = p.pt, sh = p.sh, variant = variantOf(p.pt, p.sh), claimed = true, source = "trade" }
		end
		saveState()
		log("DEPOSIT", ("received from @%s: %s gems, %d pet(s) -> reporting to site"):format(tostring(uname), tostring(rGems), #rPets))
		flushDeposits()
	end
	State.inflight = nil; saveState()
end
pcall(function()
	local ev = net("Trading: Add History")
	if ev then
		ev.OnClientEvent:Connect(function(h)
			local ok, e = pcall(onHistory, h)
			if not ok then wlog("TRADE", "history handler crashed: " .. tostring(e)) end
		end)
	end
end)

local function tradeTick()
	local st = getState()
	if not st then
		if cur then lastTrade = cur; cur = nil end
		acceptRequests()
		return
	end
	local me = myIndex(st)
	if not me then return end
	local oth = 3 - me

	if declined[st._id] then
		if os.clock() - declined[st._id] > 3 then cur = { id = st._id }; declineTrade("retry decline") end
		return
	end

	if not cur or cur.id ~= st._id then
		loadPets()
		local other = st._players[oth]
		cur = { id = st._id, other = other, startedAt = os.clock() }
		log("TRADE", ("trade #%s with @%s started"):format(tostring(st._id), tostring(other and other.Name)))
		local wds = (other and ROLE ~= "deposit") and fetchWithdrawals(other) or {}
		cur.plan = buildPlan(wds)
		log("TRADE", ("pending withdrawals: %d, adding %d item(s) (%d pets, %s gems)"):format(#wds, #cur.plan.items, #cur.plan.pets, tostring(cur.plan.gems)))
		for _, it in ipairs(cur.plan.items) do
			if not addItem(it) then declineTrade("could not add " .. it.class .. " to the trade") return end
			task.wait(0.4)
		end
		st = getState()
		if not st then return end
	end

	if st._executing then return end
	if os.clock() - cur.startedAt > TRADE_TIMEOUT then declineTrade("timeout") return end

	local theirs = listItems(st, oth)
	local ev, why = evalTheirs(theirs)
	if not ev then declineTrade(why) return end
	if not mineMatches(st, me, cur.plan) then declineTrade("my offer differs from the plan") return end

	local nothing = (#cur.plan.items == 0 and #theirs == 0)
	local payingOut = cur.plan ~= nil and #cur.plan.wids > 0
	local theyAdded = #theirs > 0
	local theirReady, theirConf = st._ready[oth], st._confirmed[oth]
	local myReady, myConf = st._ready[me], st._confirmed[me]

	if myReady and cur.readySig and st._counter ~= cur.readySig then declineTrade("trade changed after I readied") return end

	if payingOut and theyAdded then
		-- hold: no ready, no confirm, the 60s timeout declines
	elseif (theirReady or payingOut) and not myReady and not nothing then
		if setFlag("Ready", true) then
			local s2 = getState()
			cur.readySig = s2 and s2._counter or st._counter
			log("TRADE", "ready (they readied)")
		else
			declineTrade("could not set ready")
			return
		end
	elseif myReady and theirReady and theirConf and not myConf then
		if cur.readySig ~= st._counter then declineTrade("trade changed before confirm") return end
		State.inflight = { id = cur.id, wids = cur.plan.wids, gems = cur.plan.gems, other = cur.other and cur.other.Name }
		saveState()
		if setFlag("Confirmed", true) then log("TRADE", "confirmed (they confirmed)")
		else declineTrade("could not confirm") return end
	end
end

-- =====================================================================
-- Mailbox engine
-- =====================================================================
local function getMailboxUI()
	local ok, guiMod = pcall(function() return require(RS.Library.Client.GUI) end)
	if not ok or not guiMod or not guiMod.MailboxMachine then
		wlog("MAIL", "GUI/MailboxMachine not found")
		return nil
	end
	local ok2, mailbox = pcall(function() return guiMod.MailboxMachine() end)
	if not ok2 or not mailbox or not mailbox.Frame then
		wlog("MAIL", "mailbox UI not open (stand at a mailbox and open it)")
		return nil
	end
	return mailbox
end

local function allTextLabels(root)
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
		if not s:lower():find("ago") and not s:lower():find("reset") then
			local token = s:match("^%s*(%d[%d,%.]*)%s*$")
			if token and token ~= "" then return token end
		end
	end
	return nil
end

local function dumpTbl(t, depth, seen)
	depth = depth or 0; seen = seen or {}
	if type(t) ~= "table" then return tostring(t) end
	if depth > 3 or seen[t] then return "{..}" end
	seen[t] = true
	local parts, n = {}, 0
	for k, v in pairs(t) do
		n += 1
		if n > 14 then table.insert(parts, "..") break end
		table.insert(parts, tostring(k) .. "=" .. dumpTbl(v, depth + 1, seen))
	end
	return "{" .. table.concat(parts, ",") .. "}"
end

-- The game's own save data knows exactly what a mail contains.
local mailDataCache = {}
local function findMailData(uuid)
	if mailDataCache[uuid] ~= nil then return mailDataCache[uuid] or nil end
	local ok, res = pcall(function()
		local save = GetSave()
		local function matches(v)
			return type(v) == "table" and (v.uuid == uuid or v.Uuid == uuid or v.UUID == uuid or v._uuid == uuid or v.id == uuid or v.ID == uuid)
		end
		local function search(root, maxTables)
			local visited, count = {}, 0
			local function walk(t, depth)
				if type(t) ~= "table" or visited[t] or depth > 5 then return nil end
				visited[t] = true
				count += 1
				if count > maxTables then return nil end
				if type(t[uuid]) == "table" then return t[uuid] end
				for _, v in pairs(t) do if matches(v) then return v end end
				for _, v in pairs(t) do
					if type(v) == "table" then
						local r = walk(v, depth + 1)
						if r then return r end
					end
				end
				return nil
			end
			return walk(root, 0)
		end
		for _, key in ipairs({ "Mailbox", "Mail", "Gifts", "MailboxInbox", "Inbox" }) do
			if type(save[key]) == "table" then
				local r = search(save[key], 3000)
				if r then return r end
			end
		end
		if type(save.Inventory) == "table" then
			for _, key in ipairs({ "Mailbox", "Mail", "Gifts" }) do
				if type(save.Inventory[key]) == "table" then
					local r = search(save.Inventory[key], 3000)
					if r then return r end
				end
			end
		end
		return search(save, 40000)
	end)
	local data = ok and res or nil
	mailDataCache[uuid] = data or false
	return data
end

local function stringsIn(t, out, depth, seen)
	out = out or {}; depth = depth or 0; seen = seen or {}
	if type(t) == "string" then table.insert(out, t)
	elseif type(t) == "table" and depth < 5 and not seen[t] then
		seen[t] = true
		for _, v in pairs(t) do stringsIn(v, out, depth + 1, seen) end
	end
	return out
end

-- Decide what a mail is. nil means "do not claim it", so nothing is ever lost.
local function classifyMail(texts, uuid, hasSuffixQty, imgs)
	local data = uuid and findMailData(uuid)
	if data then
		if DEBUG_MAIL then log("MAILDBG", "SAVEDATA -> " .. dumpTbl(data):sub(0, 380)) end
		local strs = stringsIn(data)
		local pt, sh = 0, false
		for _, str in ipairs(strs) do
			if str == "Diamonds" then return "gems", nil, "save" end
		end
		for _, str in ipairs(strs) do
			local hit = knownPets[str:lower()]
			if hit then
				local low = str:lower()
				if low:find("shiny") then sh = true end
				if low:find("golden") then pt = 1 end
				if low:find("rainbow") then pt = 2 end
				return "pet", hit, "save", pt, sh
			end
		end
		return nil, nil, "save-other"
	end
	local pet, pt, sh
	for _, t in ipairs(texts) do
		local s = tostring(t.Text or ""):gsub("^%s*", ""):gsub("%s*$", "")
		local hit = knownPets[s:lower()]
		if hit then
			local low = s:lower()
			if low:find("shiny") then sh = true end
			if low:find("golden") then pt = 1 end
			if low:find("rainbow") then pt = 2 end
			pet = hit break
		end
	end
	if pet then return "pet", pet, "ui", pt, sh end
	for _, id in ipairs(imgs or {}) do
		if iconToPet[id] then return "pet", iconToPet[id], "icon", 0, false end
	end
	for _, t in ipairs(texts) do
		local s = tostring(t.Text or ""):lower()
		if s:find("diamond") or s:find("gem") then return "gems", nil, "ui" end
	end
	for _, t in ipairs(texts) do
		if tostring(t.Text or ""):match("^%s*%d[%d,%.]*%s*[kKmMbBtT]%s*$") then return "gems", nil, "ui" end
	end
	if hasSuffixQty then return "gems", nil, "qty-heuristic" end
	return nil
end

local function collectMailboxMails()
	local mailbox = getMailboxUI()
	if not mailbox then return {} end
	local giftsFrame = mailbox.Frame:FindFirstChild("GiftsFrame")
	if not giftsFrame then wlog("MAIL", "no GiftsFrame (open the Gifts tab)") return {} end
	local itemsFrame = giftsFrame:FindFirstChild("ItemsFrame")
	if not itemsFrame then wlog("MAIL", "no ItemsFrame") return {} end
	local mails = {}
	for _, child in ipairs(itemsFrame:GetChildren()) do
		if child:IsA("UIGridLayout") or child:IsA("UIListLayout") or child:IsA("UIPadding") then continue end
		if not child:IsA("Frame") and not child:IsA("ImageButton") and not child:IsA("ImageLabel") then continue end
		if child:GetAttribute("Template") then continue end
		local texts = allTextLabels(child)
		if DEBUG_MAIL then
			local parts = {}
			for _, t in ipairs(texts) do table.insert(parts, ("[%s]=%q"):format(t.Name, tostring(t.Text))) end
			log("MAILDBG", child.ClassName .. " " .. child.Name .. " TEXTS -> " .. table.concat(parts, " "))
		end
		local imgs = {}
		for _, d in ipairs(child:GetDescendants()) do
			if d:IsA("ImageLabel") or d:IsA("ImageButton") then
				local id = tostring(d.Image):match("(%d+)$")
				if id then table.insert(imgs, id) end
			end
		end
		local qtyTok = pickQuantity(texts)
		local hasSuffixQty = qtyTok ~= nil and tostring(qtyTok):match("[kKmMbBtT]$") ~= nil
		local kind, petName, how, pt, sh = classifyMail(texts, child.Name, hasSuffixQty, imgs)
		if DEBUG_MAIL then
			log("MAILDBG", ("uuid=%s kind=%s pet=%s via=%s qty=%s"):format(child.Name, tostring(kind), tostring(petName), tostring(how), tostring(qtyTok)))
		end
		table.insert(mails, { uuid = child.Name, sender = pickSender(texts), qty = pickQuantity(texts), kind = kind, pet = petName, pt = pt or 0, sh = sh or false })
	end
	return mails
end

local function claimMails()
	loadPets()
	flushDeposits()

	local mails = collectMailboxMails()
	if #mails == 0 then return end
	local claimRemote = net("Mailbox: Claim")
	if not claimRemote then wlog("MAIL", "Mailbox: Claim remote missing") return end
	local claimedNow = 0

	for _, mail in ipairs(mails) do
		if State.deposits[mail.uuid] then continue end
		local senderId, senderErr = nil, "no sender"
		if mail.sender then senderId, senderErr = usernameToUserId(mail.sender) end
		local qtyNum = mail.qty and parseAmount(mail.qty) or nil
		local problem
		if not mail.kind then problem = "unrecognised item - left in mailbox"
		elseif not senderId then problem = "cannot resolve sender: " .. tostring(senderErr)
		elseif mail.kind == "gems" and (not qtyNum or qtyNum <= 0) then problem = "cannot read gem amount"
		end
		if problem then
			wlog("MAIL", ("SKIP uuid=%s: %s"):format(mail.uuid, problem))
			continue
		end

		local success, result = pcall(function() return claimRemote:InvokeServer({ mail.uuid }) end)
		if success and result then
			State.deposits[mail.uuid] = {
				uuid = mail.uuid,
				roblox_id = senderId,
				username = cleanName(mail.sender),
				qty = mail.kind == "gems" and math.floor(qtyNum) or 0,
				pet = mail.kind == "pet" and mail.pet or nil,
				pt = mail.pt,
				sh = mail.sh,
				variant = mail.kind == "pet" and variantOf(mail.pt, mail.sh) or nil,
				claimed = true,
				source = "mailbox",
			}
			saveState() -- persist BEFORE telling the site
			claimedNow += 1
			log("MAIL", ("CLAIMED uuid=%s from %s: %s"):format(mail.uuid, tostring(mail.sender),
				mail.kind == "pet" and mail.pet or (tostring(qtyNum) .. " gems")))
		else
			wlog("MAIL", ("claim failed uuid=%s: %s"):format(mail.uuid, tostring(success and "returned false" or result)))
		end
		task.wait(CLAIM_DELAY)
	end

	if claimedNow > 0 then flushDeposits() end
end

-- Mailbox payout. NOTE: Mailbox: Send returns (false, reason) on refusal without throwing,
-- so a successful pcall is not enough - the return value must be checked too.
local function mailSend(username, category, itemKey, amount)
	local remote = net("Mailbox: Send")
	if not remote then return false, "Mailbox: Send remote missing" end
	local ok, r1, r2 = pcall(function()
		return remote:InvokeServer(tostring(username), MAIL_TITLE, category, itemKey, amount)
	end)
	if not ok then return false, tostring(r1) end
	if r1 == false then return false, tostring(r2 or "mailbox refused") end
	return true
end

local function mailPayout(w)
	local uname = cleanName(w.username)
	if uname == "" then return false, "withdrawal has no username", true end
	if (w.type or "gems") == "pet" then
		local name = tostring(w.pet_name or w.pet or "")
		local wantPt, wantSh = tonumber(w.pt) or 0, w.sh and true or false
		local save = GetSave()
		local bestUid, bestScore = nil, -1
		for uid, p in pairs(save.Inventory.Pet or {}) do
			if tostring(p.id) == name then
				local pt, sh = tonumber(p.pt) or 0, p.sh and true or false
				local score = 0
				if pt == wantPt then score += 2 end
				if sh == wantSh then score += 1 end
				if score > bestScore then bestUid, bestScore = uid, score end
			end
		end
		if not bestUid then return false, "bot out of stock: " .. name, false, true end
		local ok, err = mailSend(uname, "Pet", bestUid, 1)
		return ok, err
	end
	local amt = parseAmount(w.amount)
	if not amt or amt <= 0 then return false, "bad amount", true end
	local dKey, dHave = diamondsKey()
	if not dKey then return false, "Diamonds entry not found", false end
	if (dHave or 0) < math.floor(amt) then return false, ("bot has %s gems, needs %s"):format(tostring(dHave), tostring(amt)), false, true end
	local ok, err = mailSend(uname, "Currency", dKey, math.floor(amt))
	return ok, err
end

local function processMailWithdrawals()
	if ROLE == "deposit" or WITHDRAW_VIA == "trade" then return end
	flushPaid()
	local wds = fetchWithdrawals(nil)
	for _, w in ipairs(wds) do
		if (w.transport or "trade") == "trade" and WITHDRAW_VIA ~= "mailbox" then continue end
		local wid = tostring(w.id)
		local ok, err, permanent, noStock = mailPayout(w)
		if ok then
			State.paid[wid] = HttpService:GenerateGUID(false)
			saveState()
			log("WITHDRAW", ("mailed payout %s to @%s (%s)"):format(wid, tostring(w.username), (w.type == "pet") and tostring(w.pet_name or w.pet) or (tostring(w.amount) .. " gems")))
			flushPaid()
		else
			wlog("WITHDRAW", ("FAILED id=%s -> @%s err=%s"):format(wid, tostring(w.username), tostring(err)))
			api("POST", "/api/bot/failed", { withdrawals = { [wid] = { reason = tostring(err), permanent = permanent and true or false, no_stock = noStock and true or false } } })
		end
		task.wait(WITHDRAWAL_DELAY)
	end
end

-- =====================================================================
-- Background threads: log shipping + heartbeat (never blocked by mail/trade work)
-- =====================================================================
local lastTick = os.clock()
local gemsCache = nil
task.spawn(function()
	while true do
		local ok, g = pcall(currentGems)
		if ok and type(g) == "number" and g == g then gemsCache = g end
		task.wait(15)
	end
end)

local lastHeartbeatOk = nil
task.spawn(function()
	while true do
		local okT, errT = pcall(function()
			local full = type(gemsCache) == "number" and gemsCache >= GEM_CAP
			local empty = type(gemsCache) == "number" and gemsCache <= 0
			local resp, err = api("POST", "/api/bot/heartbeat", {
				bot = BOT_NAME,
				gems = gemsCache,
				version = VERSION,
				stage = empty and "out-of-stock" or (full and "inventory-full" or STAGE),
				role = ROLE,
				transport = WITHDRAW_VIA,
				pending_paid = countKeys(State.paid),
				pending_deposits = countKeys(State.deposits),
			}, 2)
			local ok = resp ~= nil
			if ok ~= lastHeartbeatOk then
				if ok then log("HEARTBEAT", "OK - bot is ONLINE on the site as @" .. BOT_NAME)
				else wlog("HEARTBEAT", "FAILED: " .. tostring(err)) end
				lastHeartbeatOk = ok
			end
		end)
		if not okT then screen("heartbeat crash: " .. tostring(errT)) end
		task.wait(HEARTBEAT_EVERY)
	end
end)

task.spawn(function()
	task.wait(3)
	while true do
		if #RemoteQ > 0 then
			local batch = RemoteQ
			RemoteQ = {}
			if not api("POST", "/api/bot/log", { bot = BOT_NAME, lines = batch }, 1) then
				for i = #batch, 1, -1 do table.insert(RemoteQ, 1, batch[i]) end
				while #RemoteQ > 100 do table.remove(RemoteQ, 1) end
			end
		end
		task.wait(8)
	end
end)

-- Watchdog: if the main loop ever stops ticking we say so instead of hanging quietly.
task.spawn(function()
	while true do
		task.wait(20)
		local stalled = os.clock() - lastTick
		if stalled > 90 then
			screen(("watchdog: main loop stalled %ds (stage %s)"):format(math.floor(stalled), STAGE))
			wlog("WATCHDOG", ("main loop stalled %ds at stage %s"):format(math.floor(stalled), STAGE))
		end
	end
end)

-- =====================================================================
-- Self test + main loop
-- =====================================================================
local function selfTest()
	log("SELFTEST", ("executor: request=%s writefile=%s readfile=%s"):format(
		tostring(typeof(request) == "function"), tostring(typeof(writefile) == "function"), tostring(typeof(readfile) == "function")))
	log("SELFTEST", ("bot=%s placeId=%s role=%s via=%s"):format(BOT_NAME, tostring(game.PlaceId), ROLE, WITHDRAW_VIA))
	local gems = gemsCache
	if gems == nil then wlog("SELFTEST", "gems not read yet - the heartbeat thread reports them once the save loads")
	else log("SELFTEST", "bot gems = " .. tostring(gems)) end
	local netOk = pcall(function()
		local n = RS:WaitForChild("Network", 5)
		n:WaitForChild("Mailbox: Send", 5):GetFullName()
		n:WaitForChild("Mailbox: Claim", 5):GetFullName()
	end)
	if netOk then log("SELFTEST", "mailbox remotes found") else wlog("SELFTEST", "mailbox remotes NOT found") end
	local info, err = api("GET", "/api/bot/withdrawals?bot=" .. HttpService:UrlEncode(BOT_NAME), nil, 1)
	if info then log("SELFTEST", ("site reachable, key accepted, %s pending withdrawal(s)"):format(tostring(info.count)))
	else wlog("SELFTEST", "site call FAILED: " .. tostring(err)) end
	loadPets()
end

local function runSafely(tag, fn)
	local ok, err = pcall(fn)
	if not ok then wlog(tag, "crashed: " .. tostring(err)) end
end

local function main()
	setStage("loading state")
	loadState()
	if countKeys(State.paid) > 0 or countKeys(State.deposits) > 0 then
		log("STATE", ("restored %d unconfirmed payout(s), %d unconfirmed deposit(s)"):format(countKeys(State.paid), countKeys(State.deposits)))
	end
	setStage("waiting for game")
	if not game:IsLoaded() then game.Loaded:Wait() end
	task.wait(5)

	-- First save read in its own thread: a slow require can then never stall the bot.
	task.spawn(function()
		local okP, errP = pcall(GetSave)
		if not okP then screen("save read: " .. tostring(errP):sub(1, 90)) end
	end)

	if ROLE ~= "deposit" then
		setStage("finding TradingCmds")
		local maxAttempts = IS_SOLARA and 20 or 8
		local lastErr
		for attempt = 1, maxAttempts do
			local ok, err = ensureTradingCmds()
			if ok then break end
			lastErr = err
			if attempt == 1 or attempt % 5 == 0 then
				log("TRADE", ("TradingCmds not ready (%s) attempt %d/%d"):format(tostring(err), attempt, maxAttempts))
				if IS_SOLARA then wlog("TRADE", "SOLARA: open a trade UI once (click a player -> Trade) so the module loads") end
			end
			task.wait(2)
		end
		if not TC then startMirror() end
		if not TC and not Mirror.on then
			wlog("TRADE", "trade engine unavailable: " .. tostring(lastErr))
			log("TRADE", "on a desktop executor you can set ALLOW_GC_SCAN = true to search memory for TradingCmds; on mobile leave it off")
		end
	end

	setStage("selftest")
	runSafely("SELFTEST", selfTest)
	setStage("running")

	local nextWithdraw, nextDeposit = os.clock(), os.clock() + 5
	while true do
		GENV.__BLOXY_BOT_STAMP = os.clock()
		lastTick = os.clock()
		local now = os.clock()
		if ROLE ~= "deposit" then
			if not TC then pcall(ensureTradingCmds) end
			runSafely("TRADE", tradeTick)
		end
		if now >= nextWithdraw then
			runSafely("WITHDRAW", processMailWithdrawals)
			runSafely("WITHDRAW", flushPaid)
			nextWithdraw = os.clock() + WITHDRAW_EVERY
		end
		if now >= nextDeposit then
			if ROLE ~= "withdraw" then runSafely("DEPOSIT", claimMails) end
			runSafely("DEPOSIT", flushDeposits)
			nextDeposit = os.clock() + DEPOSIT_EVERY
		end
		task.wait(0.5)
	end
end

local okM, errM = xpcall(main, function(e) return tostring(e) .. "\n" .. tostring(debug.traceback()) end)
if not okM then
	STAGE = "CRASHED"
	wlog("FATAL", tostring(errM):sub(0, 300))
	while true do task.wait(5) end -- keep heartbeat alive so the crash reaches the site
end
