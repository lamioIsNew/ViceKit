--!nocheck
-- ViceKit Luau SDK core. Runs inside the per-mod sandboxed Luau VM.
-- All game access goes through __vicekit_host_call -> RuntimeAgent -> CommandBus.

ViceKit = {}
ViceKit.VERSION = "0.1.0"
ViceKit.API_VERSION = "1.0"

local VKJson = {}
local arrayMt = {}

function ViceKit.array(t)
    return setmetatable(t or {}, arrayMt)
end

local function escapeString(s)
    s = string.gsub(s, "\\", "\\\\")
    s = string.gsub(s, '"', '\\"')
    s = string.gsub(s, "\n", "\\n")
    s = string.gsub(s, "\r", "\\r")
    s = string.gsub(s, "\t", "\\t")
    s = string.gsub(s, "[%z\1-\31]", function(c)
        return string.format("\\u%04x", string.byte(c))
    end)
    return '"' .. s .. '"'
end

local function isArray(t)
    if getmetatable(t) == arrayMt then
        return true
    end
    local count = 0
    local maxIndex = 0
    for k, _ in pairs(t) do
        if type(k) ~= "number" or k < 1 or k % 1 ~= 0 then
            return false
        end
        count = count + 1
        if k > maxIndex then
            maxIndex = k
        end
    end
    return count > 0 and count == maxIndex
end

local function encodeValue(v, depth, seen)
    depth = depth or 0
    seen = seen or {}
    if depth > 40 then
        error("VK_E_ARG: JSON encode depth exceeded")
    end
    local tv = type(v)
    if v == nil then
        return "null"
    elseif tv == "boolean" then
        return v and "true" or "false"
    elseif tv == "number" then
        if v ~= v or v == math.huge or v == -math.huge then
            return "null"
        end
        if v % 1 == 0 and math.abs(v) < 1e15 then
            return string.format("%d", v)
        end
        return string.format("%.14g", v)
    elseif tv == "string" then
        return escapeString(v)
    elseif tv == "table" then
        if seen[v] then
            error("VK_E_ARG: circular table cannot be encoded to JSON")
        end
        seen[v] = true
        local out = {}
        if isArray(v) then
            for i = 1, #v do
                out[i] = encodeValue(v[i], depth + 1, seen)
            end
            seen[v] = nil
            return "[" .. table.concat(out, ",") .. "]"
        end
        local keys = {}
        for k, _ in pairs(v) do
            if type(k) ~= "string" and type(k) ~= "number" then
                error("VK_E_ARG: JSON object keys must be strings or numbers")
            end
            table.insert(keys, k)
        end
        table.sort(keys, function(a, b)
            return tostring(a) < tostring(b)
        end)
        for _, k in ipairs(keys) do
            local val = v[k]
            if val ~= nil then
                table.insert(out, escapeString(tostring(k)) .. ":" .. encodeValue(val, depth + 1, seen))
            end
        end
        seen[v] = nil
        return "{" .. table.concat(out, ",") .. "}"
    else
        error("VK_E_ARG: unsupported JSON value type " .. tv)
    end
end

function VKJson.encode(v)
    return encodeValue(v, 0, {})
end

local function skipWs(s, i)
    while i <= #s do
        local c = string.sub(s, i, i)
        if c == " " or c == "\t" or c == "\n" or c == "\r" then
            i = i + 1
        else
            break
        end
    end
    return i
end

local parseValue

local function parseString(s, i)
    -- i points at the opening quote
    i = i + 1
    local out = {}
    while i <= #s do
        local c = string.sub(s, i, i)
        if c == '"' then
            return table.concat(out), i + 1
        elseif c == "\\" then
            local esc = string.sub(s, i + 1, i + 1)
            if esc == '"' or esc == "\\" or esc == "/" then
                table.insert(out, esc)
                i = i + 2
            elseif esc == "b" then
                table.insert(out, "\b")
                i = i + 2
            elseif esc == "f" then
                table.insert(out, "\f")
                i = i + 2
            elseif esc == "n" then
                table.insert(out, "\n")
                i = i + 2
            elseif esc == "r" then
                table.insert(out, "\r")
                i = i + 2
            elseif esc == "t" then
                table.insert(out, "\t")
                i = i + 2
            elseif esc == "u" then
                local hex = string.sub(s, i + 2, i + 5)
                local code = tonumber(hex, 16)
                if not code then
                    error("VK_E_PROTOCOL: invalid unicode escape")
                end
                table.insert(out, utf8.char(code))
                i = i + 6
            else
                error("VK_E_PROTOCOL: invalid JSON escape")
            end
        else
            table.insert(out, c)
            i = i + 1
        end
    end
    error("VK_E_PROTOCOL: unterminated JSON string")
end

local function parseNumber(s, i)
    local rest = string.sub(s, i)
    local numStr = string.match(rest, "^-?%d+%.?%d*[eE]?[+-]?%d*")
    if not numStr or numStr == "" then
        error("VK_E_PROTOCOL: invalid JSON number at " .. tostring(i))
    end
    local num = tonumber(numStr)
    if num == nil then
        error("VK_E_PROTOCOL: invalid JSON number literal")
    end
    return num, i + #numStr
end

local function parseArray(s, i)
    -- i points at '['
    local arr = {}
    i = skipWs(s, i + 1)
    if string.sub(s, i, i) == "]" then
        return arr, i + 1
    end
    while true do
        local val
        val, i = parseValue(s, i)
        table.insert(arr, val)
        i = skipWs(s, i)
        local c = string.sub(s, i, i)
        if c == "," then
            i = skipWs(s, i + 1)
        elseif c == "]" then
            return arr, i + 1
        else
            error("VK_E_PROTOCOL: expected ',' or ']' in JSON array")
        end
    end
end

local function parseObject(s, i)
    -- i points at '{'
    local obj = {}
    i = skipWs(s, i + 1)
    if string.sub(s, i, i) == "}" then
        return obj, i + 1
    end
    while true do
        if string.sub(s, i, i) ~= '"' then
            error("VK_E_PROTOCOL: expected JSON object key")
        end
        local key
        key, i = parseString(s, i)
        i = skipWs(s, i)
        if string.sub(s, i, i) ~= ":" then
            error("VK_E_PROTOCOL: expected ':' in JSON object")
        end
        i = skipWs(s, i + 1)
        local val
        val, i = parseValue(s, i)
        obj[key] = val
        i = skipWs(s, i)
        local c = string.sub(s, i, i)
        if c == "," then
            i = skipWs(s, i + 1)
        elseif c == "}" then
            return obj, i + 1
        else
            error("VK_E_PROTOCOL: expected ',' or '}' in JSON object")
        end
    end
end

parseValue = function(s, i)
    i = skipWs(s, i)
    local c = string.sub(s, i, i)
    if c == '"' then
        return parseString(s, i)
    elseif c == "{" then
        return parseObject(s, i)
    elseif c == "[" then
        return parseArray(s, i)
    elseif c == "t" and string.sub(s, i, i + 3) == "true" then
        return true, i + 4
    elseif c == "f" and string.sub(s, i, i + 4) == "false" then
        return false, i + 5
    elseif c == "n" and string.sub(s, i, i + 3) == "null" then
        return nil, i + 4
    else
        return parseNumber(s, i)
    end
end

function VKJson.decode(text)
    if type(text) ~= "string" then
        error("VK_E_PROTOCOL: JSON decode expects a string")
    end
    local val, i = parseValue(text, 1)
    i = skipWs(text, i)
    if i <= #text then
        error("VK_E_PROTOCOL: trailing characters after JSON value")
    end
    return val
end

ViceKit._json = VKJson

local function hostCall(method, args)
    if type(method) ~= "string" or method == "" then
        error("VK_E_ARG: API method must be a non-empty string", 2)
    end
    local payload = VKJson.encode(args or {})
    local raw = __vicekit_host_call(method, payload)
    local ok, res = pcall(VKJson.decode, raw)
    if not ok or type(res) ~= "table" then
        return false, { code = "VK_E_PROTOCOL", message = "invalid host response" }
    end
    if res.ok == true then
        return true, res.value
    end
    return false, res.error or { code = "VK_E_SCRIPT", message = "host call failed" }
end

function ViceKit.invoke(method, args)
    return hostCall(method, args)
end

function ViceKit.call(method, args)
    local ok, res = hostCall(method, args)
    if ok then
        return res
    end
    local code = (type(res) == "table" and res.code) or "VK_E_SCRIPT"
    local message = (type(res) == "table" and res.message) or "host call failed"
    error(string.format("%s: %s", code, message), 2)
end

function ViceKit.log(...)
    print(...)
end

function ViceKit.version()
    return ViceKit.VERSION
end
