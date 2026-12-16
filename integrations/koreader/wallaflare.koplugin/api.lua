--[[
    Wallaflare HTTP/HTTPS API Client for KOReader
--]]

local http = require("socket.http")
local https = require("ssl.https")
local ltn12 = require("ltn12")
local logger = require("logger")
local socket = require("socket")

-- Fallback JSON decoder / encoder
local JSON = nil
local ok_json, mod_json = pcall(require, "json")
if ok_json then
    JSON = mod_json
else
    local ok_rapid, mod_rapid = pcall(require, "rapidjson")
    if ok_rapid then
        JSON = mod_rapid
    end
end

local Api = {}

function Api.normalizeUrl(url)
    if not url or url == "" then return "" end
    url = url:gsub("^%s+", ""):gsub("%s+$", "")
    url = url:gsub("/+$", "")
    if not url:match("^https?://") then
        url = "https://" .. url
    end
    return url
end

local function escapeJsonString(s)
    local out = s:gsub('[\\"%c]', function(c)
        local b = string.byte(c)
        if c == '\\' then return '\\\\'
        elseif c == '"' then return '\\"'
        elseif b == 8 then return '\\b'
        elseif b == 12 then return '\\f'
        elseif b == 10 then return '\\n'
        elseif b == 13 then return '\\r'
        elseif b == 9 then return '\\t'
        else return string.format('\\u%04x', b)
        end
    end)
    return '"' .. out .. '"'
end

local function isSequentialArray(tbl)
    local count = 0
    for k, _ in pairs(tbl) do
        if type(k) ~= "number" or k <= 0 or math.floor(k) ~= k then
            return false, 0
        end
        count = count + 1
    end
    if count == 0 then
        return false, 0
    end
    for i = 1, count do
        if tbl[i] == nil then
            return false, 0
        end
    end
    return true, count
end

function Api.jsonEncode(tbl)
    if JSON and JSON.encode then
        local ok, res = pcall(JSON.encode, tbl)
        if ok and res then return res end
    end
    -- Hardened fallback JSON serializer
    if tbl == nil then
        return "null"
    end
    if type(tbl) ~= "table" then
        if type(tbl) == "string" then
            return escapeJsonString(tbl)
        elseif type(tbl) == "boolean" or type(tbl) == "number" then
            return tostring(tbl)
        else
            return escapeJsonString(tostring(tbl))
        end
    end
    local parts = {}
    local is_array, arr_len = isSequentialArray(tbl)
    if is_array then
        for i = 1, arr_len do
            table.insert(parts, Api.jsonEncode(tbl[i]))
        end
        return "[" .. table.concat(parts, ",") .. "]"
    else
        for k, v in pairs(tbl) do
            table.insert(parts, escapeJsonString(tostring(k)) .. ":" .. Api.jsonEncode(v))
        end
        return "{" .. table.concat(parts, ",") .. "}"
    end
end

function Api.compareSemVer(a, b)
    local function parse(v)
        local nums = {}
        for part in tostring(v or "0.0.0"):gmatch("(%d+)") do
            table.insert(nums, tonumber(part) or 0)
        end
        return nums
    end
    local pa = parse(a)
    local pb = parse(b)
    local len = math.max(#pa, #pb, 3)
    for i = 1, len do
        local na = pa[i] or 0
        local nb = pb[i] or 0
        if na > nb then return 1 end
        if na < nb then return -1 end
    end
    return 0
end

function Api.request(opts)
    local url = opts.url
    local method = opts.method or "GET"
    local token = opts.token or ""
    local body = opts.body
    local timeout = opts.timeout or 20

    if not url or url == "" then
        return nil, "Missing URL"
    end

    local is_https = url:match("^https://") ~= nil
    local requester = is_https and https or http

    local response_chunks = {}
    local req_headers = {
        ["User-Agent"] = "KOReader-Wallaflare/1.0",
        ["Accept"] = "application/json",
    }

    if token and token ~= "" then
        req_headers["Authorization"] = "Bearer " .. token
    end

    local source = nil
    if body then
        req_headers["Content-Type"] = "application/json"
        req_headers["Content-Length"] = string.len(body)
        source = ltn12.source.string(body)
    end

    local request_params = {
        url = url,
        method = method,
        headers = req_headers,
        sink = ltn12.sink.table(response_chunks),
        source = source,
        timeout = timeout,
    }

    local ok, one_or_err, code, headers, status_line = pcall(requester.request, request_params)
    if not ok then
        logger.err("Wallaflare: Request exception: " .. tostring(one_or_err))
        return nil, "Network request failed: " .. tostring(one_or_err)
    end

    if not one_or_err then
        local err_msg = tostring(code or "connection failed")
        logger.err("Wallaflare: Request failed: " .. err_msg)
        return nil, "No response from server: " .. err_msg
    end

    if not code then
        return nil, "No response from server: missing status code"
    end

    local response_str = table.concat(response_chunks)
    local num_code = tonumber(code) or 0

    if num_code == 401 or num_code == 403 then
        return nil, "Authentication failed (HTTP " .. num_code .. ")", num_code
    elseif num_code == 429 then
        return nil, "Rate limited by server (HTTP 429). Please wait.", num_code
    elseif num_code < 200 or num_code >= 300 then
        return nil, "Server returned HTTP " .. num_code .. ": " .. response_str:sub(1, 200), num_code
    end

    if JSON and response_str and response_str ~= "" then
        local decode_ok, decoded = pcall(JSON.decode, response_str)
        if decode_ok and type(decoded) == "table" then
            return decoded, nil, num_code
        end
    end

    return response_str, nil, num_code
end

function Api.testConnection(server_url, auth_token)
    server_url = Api.normalizeUrl(server_url)
    if server_url == "" then
        return false, "Server URL is required"
    end
    local url = server_url .. "/api/sync.json?since_rev=0&perPage=1"
    local res, err = Api.request{
        url = url,
        token = auth_token,
        timeout = 10,
    }
    if not res then
        return false, err
    end
    return true, "Connection successful"
end

function Api.exchangePasswordForToken(server_url, password, device_name)
    server_url = Api.normalizeUrl(server_url)
    if server_url == "" then
        return nil, "Server URL is required"
    end
    if not password or password == "" then
        return nil, "Password is required"
    end

    local url = server_url .. "/api/auth/token"
    local body = Api.jsonEncode({
        password = password,
        label = device_name or "KOReader",
    })

    local res, err, code = Api.request{
        url = url,
        method = "POST",
        body = body,
        timeout = 15,
    }

    if not res then
        return nil, err or "Failed to connect to server"
    end

    if type(res) == "table" and res.token then
        return res.token, nil
    end

    return nil, "Invalid response from server"
end

function Api.fetchSync(server_url, auth_token, since_rev, filter_type, page, per_page, sync_tag)
    server_url = Api.normalizeUrl(server_url)
    since_rev = tonumber(since_rev) or 0
    page = tonumber(page) or 1
    per_page = tonumber(per_page) or 50

    local url = server_url .. "/api/sync.json?page=" .. page .. "&perPage=" .. per_page
    if since_rev > 0 then
        url = url .. "&since_rev=" .. since_rev
    end
    if filter_type == "unread" then
        url = url .. "&archive=0"
    elseif filter_type == "starred" then
        url = url .. "&starred=1"
    end
    if sync_tag and sync_tag ~= "" then
        local encoded_tag = sync_tag:gsub("([^%w%-%._~])", function(c)
            return string.format("%%%02X", string.byte(c))
        end)
        url = url .. "&tag=" .. encoded_tag
    end

    return Api.request{
        url = url,
        token = auth_token,
        timeout = 25,
    }
end

function Api.checkPluginUpdate(server_url, auth_token, current_version)
    server_url = Api.normalizeUrl(server_url)
    if server_url == "" then
        return false, nil, "Server URL is required"
    end
    local url = server_url .. "/api/app/koplugin/version.json"
    local res, err = Api.request{
        url = url,
        token = auth_token,
        timeout = 10,
    }
    if not res or type(res) ~= "table" or not res.version then
        return false, nil, err or "Invalid version response"
    end

    local is_newer = Api.compareSemVer(res.version, current_version) > 0
    return is_newer, res.version, res
end

function Api.fetchPluginFiles(server_url, auth_token)
    server_url = Api.normalizeUrl(server_url)
    local url = server_url .. "/api/app/koplugin/files.json"
    local res, err = Api.request{
        url = url,
        token = auth_token,
        timeout = 20,
    }
    if not res or type(res) ~= "table" or not res.files then
        return nil, err or "Failed to retrieve plugin files payload"
    end
    return res.files, res.version
end

function Api.downloadEpub(server_url, auth_token, entry_id, target_filepath)
    server_url = Api.normalizeUrl(server_url)
    local url = server_url .. "/api/entries/" .. entry_id .. "/export.epub"
    local tmp_path = target_filepath .. ".tmp"

    local file, open_err = io.open(tmp_path, "w+b")
    if not file then
        return false, "Failed to create local file: " .. tostring(open_err)
    end

    local is_https = url:match("^https://") ~= nil
    local requester = is_https and https or http

    local req_headers = {
        ["User-Agent"] = "KOReader-Wallaflare/1.0",
    }
    if auth_token and auth_token ~= "" then
        req_headers["Authorization"] = "Bearer " .. auth_token
    end

    local ok, one_or_err, code, headers, status_line = pcall(requester.request, {
        url = url,
        method = "GET",
        headers = req_headers,
        sink = ltn12.sink.file(file),
        timeout = 30,
    })

    if io.type(file) == "file" then
        pcall(function() file:close() end)
    end

    local num_code = tonumber(code) or 0
    if not ok or num_code ~= 200 then
        os.remove(tmp_path)
        return false, "EPUB download failed (HTTP " .. tostring(code or one_or_err) .. ")"
    end

    -- Verify non-zero file size
    local check_file = io.open(tmp_path, "rb")
    if check_file then
        local size = check_file:seek("end")
        check_file:close()
        if size and size > 0 then
            os.remove(target_filepath) -- remove old version if present
            os.rename(tmp_path, target_filepath)
            return true, nil
        end
    end

    os.remove(tmp_path)
    return false, "Downloaded EPUB was 0 bytes"
end

function Api.sendPatch(server_url, auth_token, entry_id, patch_table)
    server_url = Api.normalizeUrl(server_url)
    local url = server_url .. "/api/entries/" .. entry_id .. ".json"
    local body_str = Api.jsonEncode(patch_table)

    return Api.request{
        url = url,
        method = "PATCH",
        token = auth_token,
        body = body_str,
        timeout = 15,
    }
end

-- Create Annotation on server (POST /api/annotations/:entryId)
function Api.createAnnotation(server_url, auth_token, entry_id, ann_data)
    server_url = Api.normalizeUrl(server_url)
    local url = server_url .. "/api/annotations/" .. entry_id
    local body_payload = {
        quote = ann_data.quote or "",
        text = ann_data.text or "",
        color = ann_data.color or "yellow",
        ranges = {},
    }
    local target = {
        selector = {
            type = "TextQuoteSelector",
            exact = ann_data.quote or "",
            prefix = ann_data.prefix,
            suffix = ann_data.suffix,
        }
    }
    if ann_data.pos0 or ann_data.pos1 or ann_data.page then
        target.koreader = {
            pos0 = ann_data.pos0,
            pos1 = ann_data.pos1,
            page = ann_data.page,
            chapter = ann_data.chapter,
        }
    end
    body_payload.target = target
    local body_str = Api.jsonEncode(body_payload)

    return Api.request{
        url = url,
        method = "POST",
        token = auth_token,
        body = body_str,
        timeout = 15,
    }
end

-- Update Annotation note / color / target (PATCH /api/annotations/:id.json)
function Api.updateAnnotation(server_url, auth_token, annotation_id, update_data)
    server_url = Api.normalizeUrl(server_url)
    local url = server_url .. "/api/annotations/" .. annotation_id .. ".json"
    local body_str = Api.jsonEncode(update_data)

    return Api.request{
        url = url,
        method = "PATCH",
        token = auth_token,
        body = body_str,
        timeout = 15,
    }
end

-- Delete Annotation from server (DELETE /api/annotations/:id.json)

-- Delete Entry from server (DELETE /api/entries/:id.json)
function Api.deleteEntry(server_url, auth_token, entry_id)
    server_url = Api.normalizeUrl(server_url)
    local url = server_url .. "/api/entries/" .. tostring(entry_id) .. ".json"

    return Api.request{
        url = url,
        method = "DELETE",
        token = auth_token,
        timeout = 15,
    }
end

function Api.deleteAnnotation(server_url, auth_token, annotation_id)
    server_url = Api.normalizeUrl(server_url)
    local url = server_url .. "/api/annotations/" .. annotation_id .. ".json"

    return Api.request{
        url = url,
        method = "DELETE",
        token = auth_token,
        timeout = 15,
    }
end

return Api
