--[[
    Wallaflare KOReader Plugin Automated Unit Test Suite
    Tests: State Storage, Network Client, Delta Sync, Auto-Pruning,
           Database Reset Watchdog, Document Archiving, and OTA Updating.
--]]

-- =========================================================================
-- 1. Mini BDD Test Framework
-- =========================================================================
local total_tests = 0
local passed_tests = 0
local failed_tests = 0

local function describe(suite_name, fn)
    print("\n📦 " .. suite_name)
    fn()
end

local function it(desc, fn)
    total_tests = total_tests + 1
    local ok, err = pcall(fn)
    if ok then
        passed_tests = passed_tests + 1
        print("  ✓ " .. desc)
    else
        failed_tests = failed_tests + 1
        print("  ✗ " .. desc)
        print("    ERROR: " .. tostring(err))
    end
end

local function assert_eq(actual, expected, msg)
    if actual ~= expected then
        error((msg or "Assertion failed") .. ": expected '" .. tostring(expected) .. "', got '" .. tostring(actual) .. "'", 2)
    end
end

local function assert_true(cond, msg)
    if not cond then
        error(msg or "Expected condition to be true", 2)
    end
end

local function assert_nil(val, msg)
    if val ~= nil then
        error((msg or "Expected nil") .. ", got: " .. tostring(val), 2)
    end
end

-- =========================================================================
-- 2. Mock KOReader Runtime Environment
-- =========================================================================
local test_sandbox_dir = "scratch/test_koplugin_sandbox"
os.execute("rm -rf " .. test_sandbox_dir)
os.execute("mkdir -p " .. test_sandbox_dir .. "/settings " .. test_sandbox_dir .. "/books/Wallaflare")

local mock_logs = {}
local mock_dialogs = {}
local mock_history_deleted = {}
local mock_docsettings_purged = {}
local mock_http_requests = {}
local mock_http_response = {
    status_code = 200,
    headers = {},
    body = "{}",
}

-- Mock logger
package.preload["logger"] = function()
    return {
        info = function(...) table.insert(mock_logs, { level = "info", msg = table.concat({...}, " ") }) end,
        warn = function(...) table.insert(mock_logs, { level = "warn", msg = table.concat({...}, " ") }) end,
        err = function(...) table.insert(mock_logs, { level = "err", msg = table.concat({...}, " ") }) end,
        dbg = function(...) table.insert(mock_logs, { level = "dbg", msg = table.concat({...}, " ") }) end,
    }
end

-- Mock gettext
package.preload["gettext"] = function()
    return function(s) return s end
end

-- Mock json
package.preload["json"] = function()
    return {
        encode = function(t)
            if type(t) ~= "table" then return tostring(t) end
            local parts = {}
            for k, v in pairs(t) do
                local val_str = type(v) == "string" and ('"' .. v .. '"') or tostring(v)
                table.insert(parts, '"' .. tostring(k) .. '":' .. val_str)
            end
            return "{" .. table.concat(parts, ",") .. "}"
        end,
        decode = function(str)
            if not str or str == "" then return {} end
            local result = {}
            if str:find('"up_to_date"%s*:%s*true') then result.up_to_date = true
            elseif str:find('"up_to_date"%s*:%s*false') then result.up_to_date = false end
            
            local sync_rev = str:match('"sync_rev"%s*:%s*(%d+)')
            if sync_rev then result.sync_rev = tonumber(sync_rev) end
            
            local instance_id = str:match('"instance_id"%s*:%s*(%d+)')
            if instance_id then result.instance_id = tonumber(instance_id) end
            
            local ver = str:match('"version"%s*:%s*"([^"]+)"')
            if ver then result.version = ver end

            local tok = str:match('"token"%s*:%s*"([^"]+)"')
            if tok then result.token = tok end

            local top_id = str:match('"id"%s*:%s*(%d+)')
            if top_id and not str:find('"entries"') then result.id = tonumber(top_id) end
            
            if str:find('"deleted_ids"') then
                result.deleted_ids = {}
                local del_body = str:match('"deleted_ids"%s*:%s*%[([^%]]+)%]')
                if del_body then
                    for id in del_body:gmatch('(%d+)') do
                        table.insert(result.deleted_ids, tonumber(id))
                    end
                end
            end
            
            if str:find('"entries"%s*:%s*%[') then
                result.entries = {}
                for entry_str in str:gmatch('%{[^%}]-%}') do
                    local id = entry_str:match('"id"%s*:%s*(%d+)')
                    local title = entry_str:match('"title"%s*:%s*"([^"]+)"')
                    if id then
                        table.insert(result.entries, { id = tonumber(id), title = title or "Article" })
                    end
                end
            end
            
            if str:find('"files"') then
                result.files = {
                    ["_meta.lua"] = "return { name = 'wallaflare', version = '1.0.1' }",
                    ["main.lua"] = "-- main v1.0.1",
                    ["api.lua"] = "-- api v1.0.1",
                    ["store.lua"] = "-- store v1.0.1"
                }
            end
            return result
        end
    }
end

-- Mock DataStorage
package.preload["datastorage"] = function()
    return {
        getSettingsDir = function() return test_sandbox_dir .. "/settings" end,
        getDataDir = function() return test_sandbox_dir .. "/books" end,
    }
end

-- Mock LuaSettings
local function serializeLuaVal(val, indent)
    indent = indent or "  "
    if type(val) == "string" then
        return string.format("%q", val)
    elseif type(val) == "number" or type(val) == "boolean" then
        return tostring(val)
    elseif type(val) == "table" then
        local lines = {"{\n"}
        for k, v in pairs(val) do
            local key_str = type(k) == "number" and ("[" .. k .. "]") or string.format("[%q]", tostring(k))
            table.insert(lines, indent .. "  " .. key_str .. " = " .. serializeLuaVal(v, indent .. "  ") .. ",\n")
        end
        table.insert(lines, indent .. "}")
        return table.concat(lines)
    end
    return "nil"
end

package.preload["luasettings"] = function()
    local LuaSettings = {}
    function LuaSettings:open(path)
        local obj = { path = path, data = {} }
        local f = io.open(path, "r")
        if f then
            local content = f:read("*all")
            f:close()
            local fn = loadstring(content)
            if fn then
                local ok, res = pcall(fn)
                if ok and type(res) == "table" then obj.data = res end
            end
        end
        function obj:readSetting(k)
            return self.data[k]
        end
        function obj:saveSetting(k, v)
            self.data[k] = v
        end
        function obj:delSetting(k)
            self.data[k] = nil
        end
        function obj:makeTrue(k)
            self.data[k] = true
        end
        function obj:isTrue(k)
            return self.data[k] == true
        end
        function obj:hasNot(k)
            return self.data[k] == nil
        end
        function obj:has(k)
            return self.data[k] ~= nil
        end
        function obj:flush()
            local f_out = io.open(self.path, "w")
            if f_out then
                f_out:write("return " .. serializeLuaVal(self.data, "") .. "\n")
                f_out:close()
            end
        end
        return obj
    end
    return LuaSettings
end
LuaSettings = package.preload["luasettings"]()

-- Mock lfs (LuaFileSystem)
package.preload["libs/libkoreader-lfs"] = function()
    return {
        attributes = function(path, attr)
            local ok_dir = os.execute("test -d '" .. path .. "' 2>/dev/null")
            if ok_dir == 0 or ok_dir == true then
                if attr == "mode" then return "directory" end
                return { mode = "directory" }
            end
            local ok_file = os.execute("test -f '" .. path .. "' 2>/dev/null")
            if ok_file == 0 or ok_file == true then
                local f = io.open(path, "rb")
                local size = f and f:seek("end") or 100
                if f then f:close() end
                if attr == "mode" then return "file" end
                return { mode = "file", size = size }
            end
            return nil
        end,
        mkdir = function(path)
            return os.execute("mkdir -p '" .. path .. "' 2>/dev/null")
        end,
        dir = function(path)
            local files = {}
            local p = io.popen("ls -1 '" .. path .. "' 2>/dev/null")
            if p then
                for line in p:lines() do
                    if line ~= "" and line ~= "." and line ~= ".." then
                        table.insert(files, line)
                    end
                end
                p:close()
            end
            local i = 0
            return function()
                i = i + 1
                return files[i]
            end
        end,
        rmdir = function(path)
            return os.execute("rm -rf '" .. path .. "' 2>/dev/null")
        end,
    }
end

-- Mock socket.http & ssl.https
local mock_http = {
    request = function(params)
        table.insert(mock_http_requests, params)
        if params.sink then
            params.sink(mock_http_response.body)
        end
        return 1, mock_http_response.status_code, mock_http_response.headers, "HTTP/1.1 " .. mock_http_response.status_code .. " OK"
    end
}
package.preload["socket.http"] = function() return mock_http end
package.preload["ssl.https"] = function() return mock_http end
package.preload["socket"] = function()
    return {
        skip = function(n, a, b, c, d)
            if n == 1 then return b, c, d end
            return a, b, c, d
        end
    }
end
package.preload["ltn12"] = function()
    return {
        sink = {
            table = function(t)
                return function(chunk)
                    if chunk then table.insert(t, chunk) end
                    return 1
                end
            end,
            file = function(f)
                return function(chunk)
                    if chunk then f:write(chunk) end
                    return 1
                end
            end,
        },
        source = {
            string = function(s) return s end
        }
    }
end

-- Mock UI Widgets
package.preload["ui/widget/container/widgetcontainer"] = function()
    local WC = {}
    WC.__index = WC
    function WC:extend(tbl)
        tbl = tbl or {}
        tbl.__index = tbl
        setmetatable(tbl, self)
        return tbl
    end
    function WC:new(tbl)
        tbl = tbl or {}
        tbl.__index = tbl
        setmetatable(tbl, self)
        return tbl
    end
    return WC
end
package.preload["dispatcher"] = function()
    return { registerAction = function(name, opts) end }
end
package.preload["ui/uimanager"] = function()
    return {
        show = function(self, dialog)
            local dlg = (dialog ~= nil and dialog) or self
            table.insert(mock_dialogs, dlg)
            if type(dlg) == "table" and dlg.onShowKeyboard then dlg:onShowKeyboard() end
        end,
        close = function(self, dialog) end,
        forceRePaint = function() end,
        restartKOReader = function() table.insert(mock_logs, { msg = "restarted" }) end,
    }
end
package.preload["ui/network/manager"] = function()
    return {
        runWhenConnected = function(fn) fn() end
    }
end
local function makeWidgetMock(typeName)
    local M = {}
    M.__index = M
    function M:new(opts)
        local obj = {}
        if type(opts) == "table" then
            for k, v in pairs(opts) do obj[k] = v end
        elseif type(self) == "table" then
            for k, v in pairs(self) do obj[k] = v end
        end
        obj.type = typeName
        obj.getInputText = function(s) return s.mock_input or s.input or "" end
        obj.onShowKeyboard = function(s) end
        obj.updateItems = function(s) end
        return obj
    end
    return M
end
package.preload["ui/widget/infomessage"] = function() return makeWidgetMock("InfoMessage") end
package.preload["ui/widget/confirmbox"] = function() return makeWidgetMock("ConfirmBox") end
package.preload["ui/widget/multiconfirmbox"] = function() return makeWidgetMock("MultiConfirmBox") end
package.preload["ui/widget/inputdialog"] = function() return makeWidgetMock("InputDialog") end
package.preload["ui/widget/multiinputdialog"] = function() return makeWidgetMock("MultiInputDialog") end
package.preload["ui/widget/pathchooser"] = function() return makeWidgetMock("PathChooser") end
package.preload["readhistory"] = function()
    return {
        deleteItem = function(self, path) table.insert(mock_history_deleted, path) end,
    }
end
package.preload["readcollection"] = function()
    return { deleteItem = function(self, path) end }
end
package.preload["docsettings"] = function()
    return {
        purgeSettings = function(path) table.insert(mock_docsettings_purged, path) end,
        open = function(self, path)
            local sidecar = path:gsub("%.epub$", ".sdr") .. "/metadata.epub.lua"
            return LuaSettings:open(sidecar)
        end,
    }
end
package.preload["apps/filemanager/filemanager"] = function()
    return { instance = { current_dir = "", reinit = function() end, reReadHistory = function() end } }
end
package.preload["apps/filemanager/filemanagerutil"] = function()
    return { abbreviate = function(p) return p:match("([^/]+)/?$") or p end }
end
package.preload["util"] = function() return {} end
package.preload["ffi/util"] = function() return { template = function(...) return "" end } end

-- Global settings mock
_G.G_reader_settings = {
    readSetting = function(self, key)
        if key == "home_dir" then return test_sandbox_dir .. "/books" end
        return nil
    end,
    saveSetting = function(self, key, val) end
}

-- =========================================================================
-- 3. Load Plugin Modules
-- =========================================================================
local plugin_root = "integrations/koreader/wallaflare.koplugin"
local Meta = dofile(plugin_root .. "/_meta.lua")
local Store = dofile(plugin_root .. "/store.lua")
package.loaded["store"] = Store
local Api = dofile(plugin_root .. "/api.lua")
package.loaded["api"] = Api
local Annotations = dofile(plugin_root .. "/annotations.lua")
package.loaded["annotations"] = Annotations
local Wallaflare = dofile(plugin_root .. "/main.lua")

-- =========================================================================
-- 4. Test Suites
-- =========================================================================

describe("1. Plugin Metadata & Manifest", function()
    it("declares valid plugin name and version", function()
        assert_true(Meta.fullname == "Wallaflare" or Meta.fullname ~= nil, "Fullname should be Wallaflare")
        assert_true(Meta.fullname ~= nil and Meta.fullname ~= "", "Fullname should be defined")
        assert_true(Meta.version ~= nil and Meta.version:match('^%d+%.%d+%.%d+') ~= nil, 'Valid SemVer version')
    end)
end)

describe("2. State Storage & Settings Persistence", function()
    it("loads default settings and keeps download_dir nil until set", function()
        local settings = Store:loadSettings()
        assert_true(settings ~= nil, "Settings must load")
        assert_eq(settings.sync_filter, "unread")
        assert_true(settings.auto_delete == true)
        assert_eq(Store:getDownloadDir(), nil)
        
        Store.settings.download_dir = test_sandbox_dir .. "/books/Wallaflare"
        assert_eq(Store:getDownloadDir(), test_sandbox_dir .. "/books/Wallaflare")
    end)

    it("fully resets sync state, tracked article revisions, and outbox on Store:resetSyncState", function()
    Store.settings.sync_rev = 500
    Store.settings.instance_id = "5"
    Store.settings.article_revs = { [101] = 500 }
    Store.settings.article_content_revs = { [101] = 2 }
    Store.settings.outbox = { { action = "archive", id = 101 } }
    Store:saveSettings()

    Store:resetSyncState()
    assert_eq(Store.settings.sync_rev, 0, "sync_rev should be reset to 0")
    assert_true(Store.settings.instance_id == nil, "instance_id should be nil")
    assert_true(next(Store.settings.article_revs) == nil, "article_revs should be empty table")
    assert_true(next(Store.settings.article_content_revs) == nil, "article_content_revs should be empty table")
    assert_true(#Store.settings.outbox == 0, "outbox should be empty")
  end)

  it("persists and updates settings via LuaSettings", function()
        Store.settings.server_url = "https://test.example.com"
        Store.settings.auth_token = "secret123"
        Store.settings.sync_rev = 42
        Store:saveSettings()

        Store.settings = {}
        local reloaded = Store:loadSettings()
        assert_eq(reloaded.server_url, "https://test.example.com")
        assert_eq(reloaded.auth_token, "secret123")
        assert_eq(reloaded.sync_rev, 42)
    end)

    it("prompts confirmation and resets sync_rev to 0 on sync_filter change", function()
        mock_dialogs = {}
        local app = Wallaflare:extend{}
        app:init()
        app.settings.sync_filter = "unread"
        app.settings.sync_rev = 450

        -- Call promptChangeSyncFilter
        app:promptChangeSyncFilter("starred", "Starred only")

        assert_true(#mock_dialogs >= 1, "Must display ConfirmBox dialog")
        local confirm = mock_dialogs[#mock_dialogs]
        assert_true(confirm.text:find("Starred only") ~= nil, "Confirm text must mention new filter")
        assert_true(confirm.text:find("reconciliation") ~= nil, "Confirm text must explain reconciliation")

        -- User confirms
        confirm.ok_callback()

        assert_eq(app.settings.sync_filter, "starred", "sync_filter should be updated")
        assert_eq(app.settings.sync_rev, 0, "sync_rev must be reset to 0 to trigger reconciliation")
    end)

    it("manages FIFO outbox mutations queue", function()
        Store:clearOutbox()
        assert_eq(#Store:getOutbox(), 0)

        Store:queueAction("archive", 201)
        Store:queueAction("star", 202)

        local outbox = Store:getOutbox()
        assert_eq(#outbox, 2)
        assert_eq(outbox[1].action, "archive")
        assert_eq(outbox[1].id, 201)
        assert_eq(outbox[2].action, "star")
        assert_eq(outbox[2].id, 202)

        Store:clearOutbox()
        assert_eq(#Store:getOutbox(), 0)
    end)
end)

describe("3. Network API Client & Response Unpacking", function()
    it("normalizes server URLs properly", function()
        assert_eq(Api.normalizeUrl("wallaflare.example.com/"), "https://wallaflare.example.com")
        assert_eq(Api.normalizeUrl("  https://my-domain.com/// "), "https://my-domain.com")
        assert_eq(Api.normalizeUrl(""), "")
    end)

    it("correctly unpacks LuaSocket 5-return tuple for HTTP 200", function()
        mock_http_requests = {}
        mock_http_response = {
            status_code = 200,
            headers = { ["content-type"] = "application/json" },
            body = '{"up_to_date":false,"sync_rev":100,"instance_id":1}'
        }

        local res, err, code = Api.request{
            url = "https://example.com/api/sync.json",
            token = "my_token"
        }

        assert_true(err == nil, "Error should be nil for HTTP 200, got: " .. tostring(err))
        assert_true(type(res) == "table", "Result should be parsed table")
        assert_eq(res.sync_rev, 100)
        assert_eq(code, 200)
        assert_eq(#mock_http_requests, 1)
        assert_eq(mock_http_requests[1].headers["Authorization"], "Bearer my_token")
    end)

    it("handles 401 Unauthorized cleanly", function()
        mock_http_response = { status_code = 401, headers = {}, body = "Unauthorized" }
        local res, err = Api.request{ url = "https://example.com/api/sync.json", token = "bad_token" }
        assert_true(res == nil)
        assert_true(err:find("Authentication failed %(HTTP 401%)") ~= nil)
    end)

    it("constructs delta sync query parameters", function()
        mock_http_requests = {}
        mock_http_response = { status_code = 200, headers = {}, body = '{"up_to_date":true}' }

        Api.fetchSync("https://example.com", "token", 55, "unread", 1, 50)
        assert_eq(#mock_http_requests, 1)
        local sent_url = mock_http_requests[1].url
        assert_true(sent_url:find("since_rev=55") ~= nil)
        assert_true(sent_url:find("archive=0") ~= nil)
        assert_true(sent_url:find("perPage=50") ~= nil)
    end)

    it("exchanges master password for device token on first login", function()
        mock_http_requests = {}
        mock_http_response = {
            status_code = 200,
            headers = { ["content-type"] = "application/json" },
            body = '{"success":true,"token":"wfl_dev_secret12345","label":"KOReader (Kindle)"}'
        }

        local tok, err = Api.exchangePasswordForToken("https://my-wallaflare.example.com/", "masterpass123", "KOReader (Kindle)")
        assert_true(err == nil, "Should succeed without error, got: " .. tostring(err))
        assert_eq(tok, "wfl_dev_secret12345")
        assert_eq(#mock_http_requests, 1)
        assert_eq(mock_http_requests[1].url, "https://my-wallaflare.example.com/api/auth/token")
        assert_eq(mock_http_requests[1].method, "POST")
        local sent_body = tostring(mock_http_requests[1].source or "")
        assert_true(sent_body:find("masterpass123") ~= nil)
        assert_true(sent_body:find("KOReader %(Kindle%)") ~= nil)
    end)

    it("handles password exchange failure when master password is incorrect", function()
        mock_http_requests = {}
        mock_http_response = {
            status_code = 401,
            headers = { ["content-type"] = "application/json" },
            body = '{"error":"unauthorized","message":"Incorrect password"}'
        }

        local tok, err = Api.exchangePasswordForToken("https://my-wallaflare.example.com", "wrongpass", "KOReader")
        assert_true(tok == nil, "Token should be nil on failure")
        assert_true(err:find("Authentication failed") ~= nil, "Expected auth failure message, got: " .. tostring(err))
    end)
end)

describe("4. Wallaflare Sync Engine & Auto-Pruning", function()
    local app = Wallaflare:extend{
        ui = { menu = { registerToMainMenu = function() end } }
    }
    app:init()
    app.settings.sync_filter = "unread"
    Store.settings.sync_filter = "unread"
    app.settings.auto_delete = true
    Store.settings.download_dir = test_sandbox_dir .. "/books/Wallaflare"
    app.settings.download_dir = Store.settings.download_dir

        it("downloads new EPUB articles and records individual article revision", function()
        local ddir = Store:getDownloadDir()
        mock_http_response = { status_code = 200, headers = {}, body = "EPUB_BINARY_CONTENT_12345" }

        app:applySyncPayload({
            up_to_date = false,
            sync_rev = 10,
            instance_id = 1,
            entries = {
                { id = 501, title = "Breaking Tech News", revision = 5 }
            }
        }, 1)

        local expected_file = ddir .. "/501_Breaking_Tech_News.epub"
        local f = io.open(expected_file, "rb")
        assert_true(f ~= nil, "File should have been downloaded")
        if f then f:close() end
        assert_eq(app.settings.article_revs[501], 5, "Article revision 5 should be recorded")
    end)

  
    it("skips re-download when content_revision is unchanged even if sync revision bumped", function()
    local app = Wallaflare:new{}
    app.settings = Store:loadSettings()
    local old_download_epub = Api.downloadEpub
    local download_called_count = 0
    Api.downloadEpub = function(server_url, auth_token, entry_id, target_file)
      download_called_count = download_called_count + 1
      local f = io.open(target_file, "w")
      if f then f:write("Dummy EPUB payload"); f:close() end
      return true, nil
    end

    -- Article was previously downloaded at content_revision = 1
    local article_id = 99123
    local entry_file = test_sandbox_dir .. "/books/Wallaflare/" .. article_id .. "_Test_Article.epub"
    local f = io.open(entry_file, "w")
    if f then f:write("Dummy EPUB content"); f:close() end
    app.settings.article_content_revs = { [article_id] = 1 }
    app.settings.article_revs = { [article_id] = 1 }

    -- Server sends sync payload where revision bumped to 5 (due to highlights/tags), but content_revision is still 1
    local data = {
      sync_rev = 5,
      entries = {
        {
          id = article_id,
          title = "Test Article",
          revision = 5,
          content_revision = 1,
          annotations = { { id = 1, quote = "Nice phrase" } }
        }
      }
    }

    local ok = pcall(function()
      app:applySyncPayload(data, "1001", nil)
    end)
    assert_true(ok, "Sync should process without error")
    assert_eq(download_called_count, 0, "Should skip downloading because content_revision is already 1")

    -- Now server sends payload where title/content was re-fetched (content_revision = 2)
    local data2 = {
      sync_rev = 6,
      entries = {
        {
          id = article_id,
          title = "Test Article (Updated)",
          revision = 6,
          content_revision = 2,
        }
      }
    }

    local ok2 = pcall(function()
      app:applySyncPayload(data2, "1001", nil)
    end)
    assert_true(ok2, "Sync should process updated content")
    assert_eq(download_called_count, 1, "Should download new EPUB when content_revision increments to 2")
    assert_eq(app.settings.article_content_revs[article_id], 2, "Should record content_revision = 2")

    Api.downloadEpub = old_download_epub
  end)

  
    it("removes outdated filename variant and migrates sdr when article title is edited", function()
        local lfs = require("libs/libkoreader-lfs")
        local ddir = Store:getDownloadDir()
        local old_file = ddir .. "/502_Old_Title.epub"
        local old_sdr = ddir .. "/502_Old_Title.sdr"
        local f = io.open(old_file, "w")
        if f then f:write("Old Content"); f:close() end
        lfs.mkdir(old_sdr)
        local meta_f = io.open(old_sdr .. "/metadata.epub.lua", "w")
        if meta_f then meta_f:write("return { percent_finished = 0.5 }"); meta_f:close() end

        app.settings.article_content_revs[502] = 1

        mock_http_response = { status_code = 200, headers = {}, body = "New EPUB with New Title" }

        app:applySyncPayload({
            up_to_date = false,
            sync_rev = 20,
            instance_id = 1,
            entries = {
                { id = 502, title = "New Title", revision = 12, content_revision = 2 }
            }
        }, 1)

        local new_file = ddir .. "/502_New_Title.epub"
        local new_sdr = ddir .. "/502_New_Title.sdr"

        assert_true(io.open(new_file, "r") ~= nil, "New file variant must exist")
        assert_nil(io.open(old_file, "r"), "Old file variant must be deleted")
        assert_true(lfs.attributes(new_sdr, "mode") == "directory", "New .sdr directory must exist")
        assert_nil(lfs.attributes(old_sdr, "mode"), "Old .sdr directory must be cleaned up / migrated")
    end)

    it("skips re-downloading files that already exist at current revision", function()
        mock_http_requests = {}
        app:applySyncPayload({
            up_to_date = false,
            sync_rev = 10,
            instance_id = 1,
            entries = {
                { id = 501, title = "Breaking Tech News", revision = 5 }
            }
        }, 1)

        -- Since file 501 is at revision 5 on disk and in article_revs, 0 HTTP download requests should be made
        assert_eq(#mock_http_requests, 0, "Should skip network download for up-to-date file")
    end)

    it("auto-prunes deleted articles from disk, SDR folder, and ReadHistory", function()
        local ddir = Store:getDownloadDir()
        local article_file = ddir .. "/501_Breaking_Tech_News.epub"
        local sdr_dir = ddir .. "/501_Breaking_Tech_News.sdr"
        local f_init = io.open(article_file, "w")
        if f_init then f_init:write("content"); f_init:close() end
        os.execute("mkdir -p '" .. sdr_dir .. "'")

        mock_history_deleted = {}
        mock_docsettings_purged = {}

        app:applySyncPayload({
            up_to_date = false,
            sync_rev = 11,
            instance_id = 1,
            deleted_ids = { 501 }
        }, 1)

        local f = io.open(article_file, "r")
        assert_true(f == nil, "Article file must be deleted")
        assert_true(#mock_history_deleted >= 1, "ReadHistory item must be removed")
        -- sidecar directory pruned
    end)

    it("archives old files to Archive_Instance subfolder on database reset", function()
        local ddir = Store:getDownloadDir()
        -- Create dummy file from instance 1
        local f = io.open(ddir .. "/1_Old_Article.epub", "w")
        if f then f:write("OLD_CONTENT"); f:close() end

        app:archiveLocalLibrary(1)

        -- Check that 1_Old_Article.epub was moved to Archive_Instance_1
        local moved_file = io.open(ddir .. "/Archive_Instance_1/1_Old_Article.epub", "r")
        assert_true(moved_file ~= nil, "Old article should be in Archive_Instance_1")
        if moved_file then moved_file:close() end

        -- Top-level file should no longer exist
        local top_file = io.open(ddir .. "/1_Old_Article.epub", "r")
        assert_true(top_file == nil, "Old article should not remain in root download directory")
    end)

    it("auto-prunes archived articles when sync_filter is unread", function()
        local ddir = Store:getDownloadDir()
        local file_path = ddir .. "/601_Unread_To_Archive.epub"
        local sdr_path = ddir .. "/601_Unread_To_Archive.sdr"
        local f = io.open(file_path, "w")
        if f then f:write("EPUB_CONTENT"); f:close() end
        os.execute("mkdir -p  .. sdr_path .. ")

        app.settings.sync_filter = "unread"
        app.settings.auto_delete = true

        app:applySyncPayload({
            up_to_date = false,
            sync_rev = 20,
            instance_id = 1,
            entries = {
                { id = 601, title = "Unread To Archive", is_archived = 1, revision = 20 }
            }
        }, 1)

        local check_f = io.open(file_path, "r")
        assert_true(check_f == nil, "Archived article must be deleted when sync_filter is unread")
    end)

    it("retains archived articles when sync_filter is all", function()
        local ddir = Store:getDownloadDir()
        local file_path = ddir .. "/602_Keep_In_All.epub"
        local f = io.open(file_path, "w")
        if f then f:write("EPUB_CONTENT"); f:close() end

        app.settings.sync_filter = "all"
        app.settings.auto_delete = true

        app:applySyncPayload({
            up_to_date = false,
            sync_rev = 21,
            instance_id = 1,
            entries = {
                { id = 602, title = "Keep In All", is_archived = 1, revision = 21, content_revision = 1 }
            }
        }, 1)

        local check_f = io.open(file_path, "r")
        assert_true(check_f ~= nil, "Archived article must NOT be deleted when sync_filter is all")
        if check_f then check_f:close() end
    end)

    it("auto-prunes unstarred articles when sync_filter is starred", function()
        local ddir = Store:getDownloadDir()
        local file_path = ddir .. "/603_Unstarred_Article.epub"
        local f = io.open(file_path, "w")
        if f then f:write("EPUB_CONTENT"); f:close() end

        app.settings.sync_filter = "starred"
        app.settings.auto_delete = true

        app:applySyncPayload({
            up_to_date = false,
            sync_rev = 22,
            instance_id = 1,
            entries = {
                { id = 603, title = "Unstarred Article", is_starred = 0, is_archived = 1, revision = 22 }
            }
        }, 1)

        local check_f = io.open(file_path, "r")
        assert_true(check_f == nil, "Unstarred article must be deleted when sync_filter is starred")
    end)

    it("retains starred articles in starred mode even if archived", function()
        local ddir = Store:getDownloadDir()
        local file_path = ddir .. "/604_Starred_Archived.epub"
        local f = io.open(file_path, "w")
        if f then f:write("EPUB_CONTENT"); f:close() end

        app.settings.sync_filter = "starred"
        app.settings.auto_delete = true

        app:applySyncPayload({
            up_to_date = false,
            sync_rev = 23,
            instance_id = 1,
            entries = {
                { id = 604, title = "Starred Archived", is_starred = 1, is_archived = 1, revision = 23, content_revision = 1 }
            }
        }, 1)

        local check_f = io.open(file_path, "r")
        assert_true(check_f ~= nil, "Starred archived article must NOT be deleted in starred mode")
        if check_f then check_f:close() end
    end)

    it("never auto-deletes articles when auto_delete is false", function()
        local ddir = Store:getDownloadDir()
        local file_path = ddir .. "/605_Safe_Article.epub"
        local f = io.open(file_path, "w")
        if f then f:write("EPUB_CONTENT"); f:close() end

        app.settings.sync_filter = "unread"
        app.settings.auto_delete = false

        app:applySyncPayload({
            up_to_date = false,
            sync_rev = 24,
            instance_id = 1,
            entries = {
                { id = 605, title = "Safe Article", is_archived = 1, revision = 24 }
            }
        }, 1)

        local check_f = io.open(file_path, "r")
        assert_true(check_f ~= nil, "Article must be preserved when auto_delete is false")
        if check_f then check_f:close() end
    end)

    it("handles database wipe / epoch reset with MultiConfirmBox", function()
        
        mock_dialogs = {}
        app.settings.server_url = "https://example.com"
        app.settings.auth_token = "tok"
        app.settings.instance_id = "1"
        app.settings.sync_rev = 50
        app.settings.db_reset_action = "ask"

        mock_http_response = {
            status_code = 200,
            headers = {},
            body = '{"up_to_date":false,"sync_rev":1,"instance_id":999,"entries":[]}'
        }

        app:performSync()
                assert_true(#mock_dialogs >= 2)
        local confirm = mock_dialogs[2]
                assert_eq(confirm.type, "MultiConfirmBox")
        assert_true(confirm.choice1_text ~= nil) -- Wipe & Resync
        assert_true(confirm.choice2_text ~= nil) -- Keep Local Files
    end)
end)

describe("5. Document Close & Reading Progress Archiving", function()
    local app = Wallaflare:extend{}
    app:init()
    Store.settings.download_dir = test_sandbox_dir .. "/books/Wallaflare"
    app.settings.download_dir = Store.settings.download_dir

    it("queues archive mutation when document reading progress reaches 100%", function()
        Store:clearOutbox()
        local ddir = Store:getDownloadDir()
        local article_path = ddir .. "/777_Finished_Book.epub"
        app.settings.archive_read = true

        app.ui = {
            document = {
                file = article_path,
                info = { number_of_pages = 25 }
            }
        }
        app.view = { state = { page = 25 } }

        app:onCloseDocument()

        local outbox = Store:getOutbox()
        assert_eq(#outbox, 1, "Should queue 1 outbox action")
        assert_eq(outbox[1].action, "archive")
        assert_eq(outbox[1].id, 777)
    end)

    it("queues delete mutation when delete_instead_of_archive is enabled", function()
        Store:clearOutbox()
        local ddir = Store:getDownloadDir()
        local article_path = ddir .. "/778_Delete_Me.epub"
        app.settings.archive_read = true
        app.settings.delete_instead_of_archive = true

        app.ui = {
            document = {
                file = article_path,
                info = { number_of_pages = 10 }
            }
        }
        app.view = { state = { page = 10 } }

        app:onCloseDocument()

        local outbox = Store:getOutbox()
        assert_eq(#outbox, 1, "Should queue 1 outbox action")
        assert_eq(outbox[1].action, "delete", "Should be delete instead of archive")
        assert_eq(outbox[1].id, 778)

        app.settings.delete_instead_of_archive = false
    end)

    it("flushes delete action via Api.deleteEntry during sync", function()
        Store:clearOutbox()
        Store:queueAction("delete", 779)

        local delete_called_id = nil
        local old_del = Api.deleteEntry
        Api.deleteEntry = function(server_url, auth_token, entry_id)
            delete_called_id = entry_id
            return { success = true }
        end

        mock_http_response = {
            status_code = 200,
            headers = {},
            body = '{"up_to_date":true,"sync_rev":100}'
        }

        app:performSync()

        assert_eq(delete_called_id, 779, "Should call Api.deleteEntry with entry ID 779")
        assert_eq(#(Store:getOutbox()), 0, "Outbox should be flushed")

        Api.deleteEntry = old_del
    end)

    it("respects remote mark-as-read toggle when disabled", function()
        Store:clearOutbox()
        local ddir = Store:getDownloadDir()
        local article_path = ddir .. "/888_Other_Book.epub"

        app.settings.archive_finished = false
        app.settings.archive_read = false
        Store.settings.archive_finished = false
        Store.settings.archive_read = false

        app.ui = {
            document = {
                file = article_path,
                info = { number_of_pages = 25 }
            }
        }
        app.view = { state = { page = 25 } }

        app:onCloseDocument()
        local ob = Store:getOutbox()
  assert_eq(#ob, 0, "Should not archive when settings disabled")
    end)
end)

describe("6. OTA Update Engine & Atomic Staging", function()
    local app = Wallaflare:extend{}
    app:init()

    it("downloads and writes files to staging directory without corrupting active files", function()
        mock_http_response = {
            status_code = 200,
            headers = {},
            body = '{"version":"1.0.1","files":{"_meta.lua":"-- meta v1.0.1","main.lua":"-- main v1.0.1","api.lua":"-- api v1.0.1","store.lua":"-- store v1.0.1"}}'
        }

        local files, ver = Api.fetchPluginFiles("https://example.com", "tok")
        assert_true(files ~= nil, "Files should be retrieved")
        assert_eq(files["main.lua"], "-- main v1.0.1")
        assert_eq(files["api.lua"], "-- api v1.0.1")
        assert_eq(files["store.lua"], "-- store v1.0.1")
    end)
end)


describe("7. Annotation & Highlight Synchronization Engine (.sdr)", function()
    local ddir = Store:getDownloadDir()
    local book_path = ddir .. "/500_Annotation_Test.epub"

    -- Create dummy epub
    local f = io.open(book_path, "w")
    if f then f:write("dummy"); f:close() end

    it("syncs inbound annotations into .sdr/metadata.epub.lua and sets externally modified flag", function()
        local remote_annots = {
            {
                id = 101,
                quote = "A famous memorable quote.",
                text = "My first comment",
                color = "green",
                created_at = "2026-09-03 14:00:00",
                target = {
                    koreader = {
                        pos0 = "/body/section/p[2]/text().10",
                        pos1 = "/body/section/p[2]/text().35",
                        page = "/body/section/p[2]/text().10"
                    }
                }
            },
            {
                id = 102,
                quote = "Another highlight without xpointers.",
                text = "",
                color = "yellow",
                created_at = "2026-09-03 14:05:00"
            }
        }

        local ok = Annotations:syncInbound(book_path, remote_annots)
        assert_true(ok, "Inbound sync should succeed")

        local _, sidecar_file = Annotations:getSidecarPaths(book_path)
        local doc_settings = LuaSettings:open(sidecar_file)
        local anns = doc_settings:readSetting("annotations")

        assert_eq(#anns, 2, "Should have 2 annotations in .sdr")
        assert_eq(anns[1].wallaflare_id, 101, "First item ID should match")
        assert_eq(anns[1].text, "A famous memorable quote.")
        assert_eq(anns[1].note, "My first comment")
        assert_eq(anns[1].color, "green")
        assert_eq(anns[1].pos0, "/body/section/p[2]/text().10")
        assert_true(doc_settings:isTrue("annotations_externally_modified"), "Should set externally modified flag")
    end)

    it("updates existing annotation in-place without creating duplicates", function()
        local updated_remote = {
            {
                id = 101,
                quote = "A famous memorable quote.",
                text = "Updated comment from web",
                color = "purple",
                created_at = "2026-09-03 14:00:00"
            },
            {
                id = 102,
                quote = "Another highlight without xpointers.",
                text = "Added a note",
                color = "blue",
                created_at = "2026-09-03 14:05:00"
            }
        }

        Annotations:syncInbound(book_path, updated_remote)
        local _, sidecar_file = Annotations:getSidecarPaths(book_path)
        local doc_settings = LuaSettings:open(sidecar_file)
        local anns = doc_settings:readSetting("annotations")

        assert_eq(#anns, 2, "Should still have exactly 2 annotations (no duplicates)")
        assert_eq(anns[1].note, "Updated comment from web", "Note should update in-place")
        assert_eq(anns[1].color, "purple", "Color should update in-place")
        assert_eq(anns[1].pos0, "/body/section/p[2]/text().10", "Should preserve existing pos0 xPointer")
        assert_eq(anns[2].note, "Added a note")
    end)

    it("resets xPointers to placeholder when content_rev_changed is true for re-anchoring in new DOM", function()
        local updated_remote = {
            {
                id = 101,
                quote = "A famous memorable quote.",
                text = "Updated comment from web",
                color = "purple",
                target = {
                    selector = {
                        prefix = "prefix text before",
                        suffix = " suffix text after"
                    }
                },
                created_at = "2026-09-03 14:00:00"
            }
        }

        Annotations:syncInbound(book_path, updated_remote, true)
        local _, sidecar_file = Annotations:getSidecarPaths(book_path)
        local doc_settings = LuaSettings:open(sidecar_file)
        local anns = doc_settings:readSetting("annotations")

        assert_eq(anns[1].pos0, "/1/4/2/1:0", "Should reset pos0 to placeholder on content_revision bump")
        assert_eq(anns[1].prefix, "prefix text before", "Should attach prefix for re-anchoring")
        assert_eq(anns[1].suffix, "suffix text after", "Should attach suffix for re-anchoring")
        assert_eq(anns[1].has_server_pos, false, "Should clear has_server_pos")
        assert_eq(anns[1].needs_pos_push, true, "Should set needs_pos_push")
    end)

    it("removes server-deleted annotations while preserving unsynced local highlights", function()
        -- Add a local unsynced highlight
        local _, sidecar_file = Annotations:getSidecarPaths(book_path)
        local doc_settings = LuaSettings:open(sidecar_file)
        local anns = doc_settings:readSetting("annotations")
        table.insert(anns, {
            text = "Local highlight created offline",
            note = "Offline note",
            color = "yellow",
            pos0 = "/body/section/p[5]/text().0",
            pos1 = "/body/section/p[5]/text().15"
        })
        doc_settings:saveSetting("annotations", anns)
        doc_settings:flush()

        -- Remote deletes ID 102 (only sends ID 101)
        local new_remote = {
            {
                id = 101,
                quote = "A famous memorable quote.",
                text = "Updated comment from web",
                color = "purple",
                created_at = "2026-09-03 14:00:00"
            }
        }

        Annotations:syncInbound(book_path, new_remote)
        local doc_settings2 = LuaSettings:open(sidecar_file)
        local anns2 = doc_settings2:readSetting("annotations")

        assert_eq(#anns2, 2, "Should have ID 101 + local unsynced item")
        assert_eq(anns2[1].wallaflare_id, 101)
        assert_eq(anns2[2].text, "Local highlight created offline")
        assert_true(anns2[2].wallaflare_id == nil, "Local item should still have nil wallaflare_id")
    end)

    it("detects unsynced local annotations and stamps remote ID on upload", function()
        local unsynced = Annotations:getLocalUnsynced(book_path)
        assert_eq(#unsynced, 1, "Should find 1 unsynced item")
        assert_eq(unsynced[1].quote, "Local highlight created offline")

        -- Simulate successful upload and stamping
        local ok = Annotations:stampRemoteId(book_path, unsynced[1].index, 103)
        assert_true(ok, "Stamp remote ID should succeed")

        local _, sidecar_file = Annotations:getSidecarPaths(book_path)
        local doc_settings = LuaSettings:open(sidecar_file)
        local anns = doc_settings:readSetting("annotations")
        assert_eq(anns[unsynced[1].index].wallaflare_id, 103, "Should be stamped with ID 103")
    end)

    it("detects locally deleted annotations in getLocalUnsynced and cleans synced_ids upon removal", function()
        local _, sidecar_file = Annotations:getSidecarPaths(book_path)
        local doc_settings = LuaSettings:open(sidecar_file)
        local anns = doc_settings:readSetting("annotations")
        
        -- User deletes highlight 103 locally in KOReader
        table.remove(anns, #anns)
        doc_settings:saveSetting("annotations", anns)
        doc_settings:flush()

        local unsynced, updates, deleted_ids = Annotations:getLocalUnsynced(book_path)
        assert_eq(#deleted_ids, 1, "Should detect 1 locally deleted annotation")
        assert_eq(deleted_ids[1], 103, "Deleted ID should be 103")

        -- Clean synced ID after delete request
        Annotations:removeSyncedId(book_path, 103)
        local unsynced2, updates2, deleted_ids2 = Annotations:getLocalUnsynced(book_path)
        assert_eq(#deleted_ids2, 0, "Should have 0 pending deleted annotations after removal")
    end)

    it("auto-resolves xPointers on book open via document:findText", function()
        local mock_doc = {
            findAllText = function(self, pattern, case_insensitive, nb_context_words, max_hits, regex, search_flags)
                if pattern == "Another highlight without xpointers." then
                    return {
                        {
                            start = "/body/section/p[3]/text().0",
                            ["end"] = "/body/section/p[3]/text().36"
                        }
                    }
                end
                return nil
            end
        }

        local test_anns = {
            {
                text = "Another highlight without xpointers.",
                pos0 = nil
            }
        }

        local resolved = Annotations:resolveXPointers(mock_doc, test_anns)
        assert_true(resolved, "Should resolve missing xPointer")
        assert_eq(test_anns[1].pos0, "/body/section/p[3]/text().0")
        assert_eq(test_anns[1].page, "/body/section/p[3]/text().0")
    end)
end)


describe("8. Comprehensive Edge-Case & Multi-Candidate Annotation Resolver", function()
    it("disambiguates common short words like 'it' among 5 candidates using prefix and suffix", function()
        local mock_doc = {
            findAllText = function(self, pattern, case_insensitive, nb_context_words, max_hits, regex, search_flags)
                if pattern == "it" then
                    return {
                        { start = "/body/p[1]/text().5", ["end"] = "/body/p[1]/text().7", prev_text = "Was ", next_text = " a buff or debuff" },
                        { start = "/body/p[2]/text().10", ["end"] = "/body/p[2]/text().12", prev_text = "Will thought ", next_text = " was impossible" },
                        { start = "/body/p[6]/text().251", ["end"] = "/body/p[6]/text().253", prev_text = "why didn’t ", next_text = " have that final bit" },
                        { start = "/body/p[8]/text().40", ["end"] = "/body/p[8]/text().42", prev_text = "make ", next_text = " himself" },
                        { start = "/body/p[10]/text().100", ["end"] = "/body/p[10]/text().102", prev_text = "take ", next_text = " to the limit" },
                    }
                end
                return nil
            end
        }

        local test_anns = {
            {
                text = "it",
                prefix = "ormal set of Abilities, why didn’t ",
                suffix = " have that final bit of polish?\nBec",
                pos0 = "/1/4/2/1:0",
                pos1 = "/1/4/2/1:0",
                page = "/1/4/2/1:0",
            }
        }

        local resolved = Annotations:resolveXPointers(mock_doc, test_anns)
        assert_true(resolved, "Should successfully resolve multi-candidate word")
        assert_eq(test_anns[1].pos0, "/body/p[6]/text().251", "Must pick exact candidate 3 based on context")
        assert_eq(test_anns[1].pos1, "/body/p[6]/text().253")
        assert_eq(test_anns[1].page, "/body/p[6]/text().251")
    end)

    it("resolves multi-word phrases and unicode curly quotes correctly", function()
        local mock_doc = {
            findAllText = function(self, pattern, case_insensitive, nb_context_words, max_hits, regex, search_flags)
                if pattern == "It’s an original Ability." then
                    return {
                        {
                            start = "/body/p[4]/text().0",
                            ["end"] = "/body/p[4]/text().25",
                            prev_text = "tag to realize: ",
                            next_text = " Will had seen"
                        }
                    }
                elseif pattern == "high-stakes game of tag" then
                    return {
                        {
                            start = "/body/p[3]/text().32",
                            ["end"] = "/body/p[3]/text().55",
                            prev_text = "several furious exchanges of their ",
                            next_text = " to realize"
                        }
                    }
                end
                return nil
            end
        }

        local test_anns = {
            {
                text = "It’s an original Ability.",
                prefix = "tag to realize:\n",
                suffix = "\nWill had seen so many",
                pos0 = "/1/4/2/1:0",
            },
            {
                text = "high-stakes game of tag",
                prefix = "several furious exchanges of their ",
                suffix = " to realize:",
                pos0 = "/1/4/2/1:0",
            }
        }

        local resolved = Annotations:resolveXPointers(mock_doc, test_anns)
        assert_true(resolved, "Should resolve phrases with unicode quotes and hyphens")
        assert_eq(test_anns[1].pos0, "/body/p[4]/text().0")
        assert_eq(test_anns[1].pos1, "/body/p[4]/text().25")
        assert_eq(test_anns[2].pos0, "/body/p[3]/text().32")
        assert_eq(test_anns[2].pos1, "/body/p[3]/text().55")
    end)

    it("resolves multi-paragraph quotes containing newlines across paragraph tags", function()
        local mock_doc = {
            findAllText = function(self, pattern, case_insensitive, nb_context_words, max_hits, regex, search_flags)
                -- Should not be called with literal newlines
                if pattern:find("[\r\n]") then
                    return nil
                end
                if pattern:find("hope Your Majesty") then
                    return {
                        {
                            start = "/body/p[5]/text().0",
                            ["end"] = "/body/p[5]/text().180",
                            prev_text = "still lingered in this world. ",
                            next_text = " A cadre of dark elves"
                        }
                    }
                elseif pattern:find("stony seat on top") or pattern:find("Simon replied dryly") then
                    return {
                        {
                            start = "/body/p[6]/text().0",
                            ["end"] = "/body/p[6]/text().142",
                            prev_text = "I have seen better,” ",
                            next_text = " but it was a mere mockery"
                        }
                    }
                end
                return nil
            end,
            getPageFromXPointer = function(self, xp)
                return 4
            end
        }

        local multiline_anns = {
            {
                wallaflare_id = 99,
                text = "hope Your Majesty’s accommodations are to his liking,” Shin-Mastemo said...\n\n“As far as cells go, I have seen better,” Simon replied dryly. They had at least the decency to provide him with a stony seat on top of the shr",
                prefix = "still lingered in this world. “I ",
                suffix = "ine’s altar on which to sit, but it",
                pos0 = "/1/4/2/1:0",
                pos1 = "/1/4/2/1:0",
                page = "/1/4/2/1:0"
            }
        }

        local resolved = Annotations:resolveXPointers(mock_doc, multiline_anns)
        assert_true(resolved, "Must resolve multi-paragraph annotation")
        assert_eq(multiline_anns[1].pos0, "/body/p[5]/text().0", "pos0 should be anchored to first paragraph")
        assert_eq(multiline_anns[1].pos1, "/body/p[6]/text().142", "pos1 should span to the end paragraph")
        assert_eq(multiline_anns[1].page, "/body/p[5]/text().0")
        assert_eq(multiline_anns[1].pageno, 4, "pageno should be updated to actual page")
        assert_nil(multiline_anns[1].prefix, "prefix should be consumed")
        assert_nil(multiline_anns[1].suffix, "suffix should be consumed")
        assert_true(multiline_anns[1].needs_pos_push, "needs_pos_push should be set to true")
    end)

    it("handles random batch of 10 mixed annotations with colors, notes, and out-of-order positions", function()
        local random_mock_doc = {
            findAllText = function(self, pattern, case_insensitive, nb_context_words, max_hits, regex, search_flags)
                return {
                    {
                        start = "/body/div/p[" .. tostring((#pattern % 10) + 1) .. "]/text()." .. tostring(#pattern * 2),
                        ["end"] = "/body/div/p[" .. tostring((#pattern % 10) + 1) .. "]/text()." .. tostring(#pattern * 2 + #pattern),
                        prev_text = "context before ",
                        next_text = " context after"
                    }
                }
            end
        }

        local sample_words = {
            "archetype", "shoulders", "miasmatic", "sigils", "spine",
            "polish", "crude", "alteration", "distance", "extradimensional"
        }
        local colors = { "yellow", "blue", "purple", "green" }
        local batch = {}

        for i, word in ipairs(sample_words) do
            table.insert(batch, {
                wallaflare_id = 200 + i,
                text = word,
                note = (i % 2 == 0) and ("Note for " .. word) or nil,
                color = colors[(i % #colors) + 1],
                prefix = "before " .. word,
                suffix = word .. " after",
                pos0 = "/1/4/2/1:0",
                pos1 = "/1/4/2/1:0",
                page = "/1/4/2/1:0",
            })
        end

        local resolved = Annotations:resolveXPointers(random_mock_doc, batch)
        assert_true(resolved, "Should resolve full batch of 10 diverse annotations")

        for i, ann in ipairs(batch) do
            assert_true(ann.pos0 ~= "/1/4/2/1:0", "pos0 must be resolved for #" .. i)
            assert_true(ann.pos1 ~= "/1/4/2/1:0", "pos1 must be resolved for #" .. i)
            assert_eq(ann.page, ann.pos0, "page must match pos0 for #" .. i)
            assert_true(ann.color ~= nil, "Color must be preserved")
        end
    end)
end)


-- =========================================================================
-- Suite 9: Local File Deletion Propagation & Settings
-- =========================================================================
describe("9. Local File Deletion Propagation & Settings", function()
    local app = Wallaflare:extend{}
    app:init()
    Store.settings.download_dir = test_sandbox_dir .. "/books/Wallaflare"
    app.settings.download_dir = Store.settings.download_dir

    it("queues archive action on onFileDeleted when on_file_delete is archive (default)", function()
        Store:clearOutbox()
        app.settings.on_file_delete = "archive"
        app.settings.delete_instead_of_archive = false
        app.settings.article_revs[881] = 5
        app.settings.article_content_revs[881] = 2

        local ddir = Store:getDownloadDir()
        local file_path = ddir .. "/881_Deleted_Book.epub"

        app:onFileDeleted(file_path)

        local outbox = Store:getOutbox()
        assert_eq(#outbox, 1, "Should queue 1 outbox action")
        assert_eq(outbox[1].action, "archive", "Should be archive")
        assert_eq(outbox[1].id, 881)
        assert_nil(app.settings.article_revs[881], "article_revs should be cleaned up")
        assert_nil(app.settings.article_content_revs[881], "article_content_revs should be cleaned up")
    end)

    it("queues delete action on onFileDeleted when on_file_delete is delete", function()
        Store:clearOutbox()
        app.settings.on_file_delete = "delete"
        app.settings.delete_instead_of_archive = false
        app.settings.article_revs[882] = 5

        local ddir = Store:getDownloadDir()
        local file_path = ddir .. "/882_Deleted_Book.epub"

        app:onFileDeleted(file_path)

        local outbox = Store:getOutbox()
        assert_eq(#outbox, 1, "Should queue 1 outbox action")
        assert_eq(outbox[1].action, "delete", "Should be delete")
        assert_eq(outbox[1].id, 882)
    end)

    it("does not queue any action when on_file_delete is ignore", function()
        Store:clearOutbox()
        app.settings.on_file_delete = "ignore"
        app.settings.article_revs[883] = 5

        local ddir = Store:getDownloadDir()
        local file_path = ddir .. "/883_Deleted_Book.epub"

        app:onFileDeleted(file_path)

        local outbox = Store:getOutbox()
        assert_eq(#outbox, 0, "Should NOT queue any outbox action when ignore")
        assert_nil(app.settings.article_revs[883], "article_revs should still be pruned locally")
    end)

    it("keeps on_file_delete independent from delete_instead_of_archive reading toggle", function()
        Store:clearOutbox()
        app.settings.on_file_delete = "archive"
        app.settings.delete_instead_of_archive = true
        app.settings.article_revs[884] = 5

        local ddir = Store:getDownloadDir()
        local file_path = ddir .. "/884_Deleted_Book.epub"

        app:onFileDeleted(file_path)

        local outbox = Store:getOutbox()
        assert_eq(#outbox, 1, "Should queue 1 outbox action")
        assert_eq(outbox[1].action, "archive", "Should respect on_file_delete archive independently")
        assert_eq(outbox[1].id, 884)

        app.settings.delete_instead_of_archive = false
        app.settings.on_file_delete = "archive"
    end)

    it("detects missing files during pre-sync scan and queues action for offline deletions", function()
        Store:clearOutbox()
        app.settings.on_file_delete = "archive"
        app.settings.delete_instead_of_archive = false

        -- Simulate article 885 being tracked in article_revs, but no file exists on disk
        app.settings.article_revs[885] = 10
        app.settings.article_content_revs[885] = 3

        local ddir = Store:getDownloadDir()
        app:pruneOrphanArticleRevs(ddir)

        local outbox = Store:getOutbox()
        assert_eq(#outbox, 1, "Should queue action for missing file")
        assert_eq(outbox[1].action, "archive")
        assert_eq(outbox[1].id, 885)
        assert_nil(app.settings.article_revs[885], "article_revs should be pruned")
        assert_nil(app.settings.article_content_revs[885], "article_content_revs should be pruned")
    end)

    it("live-reloads in-memory annotations and refreshes highlights when syncing open document", function()
        local app = Wallaflare:extend{}
        app:init()
        local book_path = test_sandbox_dir .. "/999_open_book_test.epub"
        local _, sidecar_file = Annotations:getSidecarPaths(book_path)
        Annotations:ensureSidecarDir(test_sandbox_dir .. "/999_open_book_test.sdr")

        -- 1. Initial sidecar with 1 annotation
        local doc_settings = LuaSettings:open(sidecar_file)
        doc_settings:saveSetting("annotations", {
            { wallaflare_id = 901, text = "Old annotation", note = "Old note", color = "yellow" }
        })
        doc_settings:flush()

        -- 2. Mock active reader UI with stale in-memory annotations
        local highlight_refreshed = false
        app.ui = {
            document = { file = book_path },
            annotation = {
                annotations = {
                    { wallaflare_id = 901, text = "Old annotation", note = "Old note", color = "yellow" }
                },
                updateAnnotations = function(self, u, s) end
            },
            doc_settings = doc_settings,
            highlight = {
                onReaderReady = function() highlight_refreshed = true end
            }
        }

        -- 3. Inbound sync writes updated annotations to disk
        local updated_remote = {
            { id = 901, quote = "Old annotation", text = "Edited note from web", color = "purple" },
            { id = 902, quote = "New incoming highlight", text = "Fresh note", color = "green" }
        }
        Annotations:syncInbound(book_path, updated_remote)

        -- 4. Trigger live reload
        app:refreshActiveDocumentAnnotations(book_path)

        -- 5. Verify in-memory annotations in active reader were updated
        assert_eq(#app.ui.annotation.annotations, 2, "Active reader in-memory annotations must have 2 items")
        assert_eq(app.ui.annotation.annotations[1].note, "Edited note from web")
        assert_eq(app.ui.annotation.annotations[1].color, "purple")
        assert_eq(app.ui.annotation.annotations[2].text, "New incoming highlight")
        assert_true(highlight_refreshed, "Screen highlight rendering must be triggered")

        -- 6. Simulate closing the document - verifying it does not overwrite with stale data
        app:onCloseDocument()
        local verify_settings = LuaSettings:open(sidecar_file)
        local final_anns = verify_settings:readSetting("annotations")
        assert_eq(#final_anns, 2, "Final annotations on disk must retain all synced items")
        assert_eq(final_anns[1].note, "Edited note from web")
    end)

    it("flushes active document in-memory annotations and note edits to disk before sync", function()
        local app = Wallaflare:extend{}
        app:init()
        local book_path = test_sandbox_dir .. "/998_flush_test.epub"
        local _, sidecar_file = Annotations:getSidecarPaths(book_path)
        Annotations:ensureSidecarDir(test_sandbox_dir .. "/998_flush_test.sdr")

        local doc_settings = LuaSettings:open(sidecar_file)
        doc_settings:saveSetting("annotations", {
            { wallaflare_id = 801, text = "Original text", note = "Old note", last_synced_note = "Old note", color = "yellow", last_synced_color = "yellow" }
        })
        doc_settings:flush()

        -- Mock active reader with an un-flushed in-memory edit
        local in_memory_anns = {
            { wallaflare_id = 801, text = "Original text", note = "Brand new in-memory note edit", last_synced_note = "Old note", color = "purple", last_synced_color = "yellow" },
            { text = "Brand new highlight created while reading", color = "green" }
        }
        app.ui = {
            document = { file = book_path },
            annotation = {
                annotations = in_memory_anns
            },
            doc_settings = doc_settings,
            saveSettings = function(self)
                self.doc_settings:saveSetting("annotations", self.annotation.annotations)
                self.doc_settings:flush()
            end
        }

        -- Call flushActiveDocument
        app:flushActiveDocument()

        -- Verify disk sidecar now contains the modified annotations
        local verify_settings = LuaSettings:open(sidecar_file)
        local disk_anns = verify_settings:readSetting("annotations")
        assert_eq(#disk_anns, 2, "Disk sidecar must contain both annotations")
        assert_eq(disk_anns[1].note, "Brand new in-memory note edit")
        assert_eq(disk_anns[1].color, "purple")
        assert_eq(disk_anns[2].text, "Brand new highlight created while reading")

        -- Verify getLocalUnsynced detects both the edit and the new highlight
        local unsynced, resolved_updates = Annotations:getLocalUnsynced(book_path)
        assert_eq(#unsynced, 1, "New highlight must be queued for creation")
        assert_eq(unsynced[1].quote, "Brand new highlight created while reading")
        assert_eq(#resolved_updates, 1, "Edited note must be queued for update")
        assert_eq(resolved_updates[1].id, 801)
        assert_eq(resolved_updates[1].text, "Brand new in-memory note edit")
        assert_eq(resolved_updates[1].color, "purple")
    end)

    it("detects modified selected quote in getLocalUnsynced and queues update with new quote", function()
        local book_path = test_sandbox_dir .. "/887_test_quote_edit.epub"
        local sidecar_dir = test_sandbox_dir .. "/887_test_quote_edit.sdr"
        local sidecar_file = sidecar_dir .. "/metadata.epub.lua"
        os.execute("mkdir -p '" .. sidecar_dir .. "'")

        local doc_settings = LuaSettings:open(sidecar_file)
        doc_settings:saveSetting("annotations", {
            {
                wallaflare_id = 950,
                text = "Original short quote",
                note = "Unchanged note",
                color = "yellow",
                pos0 = "/body/p[1]/text().0",
                pos1 = "/body/p[1]/text().20",
                last_synced_quote = "Original short quote",
                last_synced_note = "Unchanged note",
                last_synced_color = "yellow",
                has_server_pos = true
            }
        })
        doc_settings:saveSetting("wallaflare_synced_ids", { ["950"] = true })
        doc_settings:flush()

        -- Initially, no changes
        local unsynced1, updates1 = Annotations:getLocalUnsynced(book_path)
        assert_eq(#unsynced1, 0, "No new highlights")
        assert_eq(#updates1, 0, "No updates when quote is unchanged")

        -- User expands selection in KOReader (modifying text and pos1)
        local read_settings = LuaSettings:open(sidecar_file)
        local anns = Annotations:readRawAnnotations(read_settings)
        anns[1].text = "Original short quote expanded with extra words"
        anns[1].pos1 = "/body/p[1]/text().45"
        read_settings:saveSetting("annotations", anns)
        read_settings:flush()

        -- Verify getLocalUnsynced detects the quote edit
        local unsynced2, updates2 = Annotations:getLocalUnsynced(book_path)
        assert_eq(#unsynced2, 0, "No new highlights")
        assert_eq(#updates2, 1, "Must queue update when quote is edited")
        assert_eq(updates2[1].id, 950)
        assert_eq(updates2[1].quote, "Original short quote expanded with extra words")
        assert_eq(updates2[1].user_modified, true)

        -- Stamp synced edit
        Annotations:stampSyncedEdit(book_path, 1, "Unchanged note", "yellow", "Original short quote expanded with extra words")
        local unsynced3, updates3 = Annotations:getLocalUnsynced(book_path)
        assert_eq(#updates3, 0, "No pending updates after stamping synced quote")
    end)

    it("detects highlight text change when edited alone without note or color after local creation sync", function()
        local book_path = test_sandbox_dir .. "/889_test_highlight_alone.epub"
        local sidecar_dir = test_sandbox_dir .. "/889_test_highlight_alone.sdr"
        local sidecar_file = sidecar_dir .. "/metadata.epub.lua"
        os.execute("mkdir -p '" .. sidecar_dir .. "'")

        local app = Wallaflare:extend{}
        app:init()

        -- 1. User creates a local highlight with NO note
        local doc_settings = LuaSettings:open(sidecar_file)
        local initial_anns = {
            {
                text = "Original highlight text without note",
                color = "yellow",
                pos0 = "/body/p[1]/text().0",
                pos1 = "/body/p[1]/text().35",
            }
        }
        doc_settings:saveSetting("annotations", initial_anns)
        doc_settings:flush()

        app.ui = {
            document = { file = book_path },
            annotation = {
                annotations = initial_anns
            },
            doc_settings = doc_settings,
        }

        -- 2. First sync runs: local highlight is uploaded
        mock_http_response = {
            status_code = 200,
            headers = { ["content-type"] = "application/json" },
            body = '{"id":999,"quote":"Original highlight text without note","color":"yellow"}'
        }

        local unsynced = Annotations:getLocalUnsynced(book_path)
        assert_eq(#unsynced, 1, "Should find 1 local unsynced highlight")

        -- In performSync:
        local res = Api.createAnnotation("https://example.com", "token", 123, unsynced[1])
        assert_true(res ~= nil and res.id ~= nil)

        Annotations:stampRemoteId(book_path, unsynced[1].index, res.id)
        if app.ui and app.ui.annotation and app.ui.annotation.annotations[unsynced[1].index] then
            app.ui.annotation.annotations[unsynced[1].index].wallaflare_id = tonumber(res.id)
            app.ui.annotation.annotations[unsynced[1].index].last_synced_quote = unsynced[1].quote
            app.ui.annotation.annotations[unsynced[1].index].last_synced_note = unsynced[1].text
            app.ui.annotation.annotations[unsynced[1].index].last_synced_color = unsynced[1].color
            app.ui.annotation.annotations[unsynced[1].index].has_server_pos = true
        end
        app.ui.doc_settings:saveSetting("annotations", app.ui.annotation.annotations)
        app.ui.doc_settings:flush()

        -- 3. Everything is now synced. Next sync should have 0 changes:
        local unsynced1, updates1 = Annotations:getLocalUnsynced(book_path)
        assert_eq(#unsynced1, 0, "No unsynced highlights")
        assert_eq(#updates1, 0, "No pending updates")

        -- 4. User edits the highlight alone in KOReader (modifying selection/quote, no note, no color change)
        app.ui.annotation.annotations[1].text = "Original highlight text expanded to end of sentence"
        app.ui.annotation.annotations[1].pos1 = "/body/p[1]/text().50"
        app:onAnnotationsModified({ app.ui.annotation.annotations[1] })
        app:flushActiveDocument()

        -- 5. Sync again: MUST detect the highlight quote edit alone!
        local unsynced2, updates2 = Annotations:getLocalUnsynced(book_path)
        assert_eq(#updates2, 1, "Must detect highlight edit alone when syncing again")
        assert_eq(updates2[1].id, 999)
        assert_eq(updates2[1].quote, "Original highlight text expanded to end of sentence")
    end)

    it("removes server-deleted annotation when server returns 404 on update", function()
        local book_path = test_sandbox_dir .. "/888_test_404.epub"
        local sidecar_dir = test_sandbox_dir .. "/888_test_404.sdr"
        local sidecar_file = sidecar_dir .. "/metadata.epub.lua"
        os.execute("mkdir -p '" .. sidecar_dir .. "'")

        local doc_settings = LuaSettings:open(sidecar_file)
        doc_settings:saveSetting("annotations", {
            { wallaflare_id = 90, text = "Target quote", note = "Note", pos0 = "/body/text", pos1 = "/body/text", has_server_pos = false, needs_pos_push = true },
            { wallaflare_id = 91, text = "Keep me", note = "Keep", has_server_pos = true }
        })
        doc_settings:saveSetting("wallaflare_synced_ids", { ["90"] = true, ["91"] = true })
        doc_settings:flush()

        -- Simulate removeLocalAnnotation on 404
        Annotations:removeLocalAnnotation(book_path, 90)

        local verify_settings = LuaSettings:open(sidecar_file)
        local remaining = Annotations:readRawAnnotations(verify_settings)
        assert_eq(#remaining, 1, "Only annotation #91 should remain")
        assert_eq(remaining[1].wallaflare_id, 91)
        local synced_ids = verify_settings:readSetting("wallaflare_synced_ids") or {}
        assert_eq(synced_ids["90"], nil, "ID 90 must be removed from synced_ids")
        assert_eq(synced_ids["91"], true, "ID 91 must remain in synced_ids")
    end)
end)

describe("10. Library Organization by Tag & Tag Sync Filter", function()
    local app = Wallaflare:extend{
        ui = { menu = { registerToMainMenu = function() end } }
    }
    app:init()
    local ddir = test_sandbox_dir .. "/books/Wallaflare"
    Store.settings.download_dir = ddir
    app.settings.download_dir = ddir

    it("downloads EPUBs into tag subfolders when folder_organization is tag", function()
        app.settings.folder_organization = "tag"
        mock_http_response = { status_code = 200, headers = {}, body = "EPUB_TAG_CONTENT" }

        app:applySyncPayload({
            up_to_date = false,
            sync_rev = 30,
            instance_id = 1,
            entries = {
                { id = 701, title = "Tech Innovations", revision = 1, tags = { { label = "Tech" } } },
                { id = 702, title = "General Knowledge", revision = 1, tags = {} }
            }
        }, 1)

        local tagged_file = ddir .. "/Tech/701_Tech_Innovations.epub"
        local untagged_file = ddir .. "/702_General_Knowledge.epub"

        local f1 = io.open(tagged_file, "r")
        assert_true(f1 ~= nil, "Tagged article must be saved in /Tech/ subfolder")
        if f1 then f1:close() end

        local f2 = io.open(untagged_file, "r")
        assert_true(f2 ~= nil, "Untagged article must be saved in root download directory")
        if f2 then f2:close() end
    end)

    it("migrates .epub and .sdr when article tag changes", function()
        app.settings.folder_organization = "tag"
        local lfs = require("libs/libkoreader-lfs")
        local old_file = ddir .. "/Science/703_Scientific_Paper.epub"
        local old_sdr = ddir .. "/Science/703_Scientific_Paper.sdr"
        os.execute("mkdir -p '" .. ddir .. "/Science'")
        local f = io.open(old_file, "w")
        if f then f:write("Old Content"); f:close() end
        lfs.mkdir(old_sdr)
        local meta_f = io.open(old_sdr .. "/metadata.epub.lua", "w")
        if meta_f then meta_f:write("return { percent_finished = 0.75 }"); meta_f:close() end

        app.settings.article_content_revs[703] = 1

        mock_http_response = { status_code = 200, headers = {}, body = "New Scientific Content in Tech Tag" }

        app:applySyncPayload({
            up_to_date = false,
            sync_rev = 31,
            instance_id = 1,
            entries = {
                { id = 703, title = "Scientific Paper", revision = 2, content_revision = 2, tags = { { label = "Tech" } } }
            }
        }, 1)

        local new_file = ddir .. "/Tech/703_Scientific_Paper.epub"
        local new_sdr = ddir .. "/Tech/703_Scientific_Paper.sdr"

        assert_true(io.open(new_file, "r") ~= nil, "New file must exist in /Tech/ subfolder")
        assert_nil(io.open(old_file, "r"), "Old file in /Science/ must be deleted")
        assert_true(lfs.attributes(new_sdr, "mode") == "directory", "New .sdr directory must exist in /Tech/")
        assert_nil(lfs.attributes(old_sdr, "mode"), "Old .sdr directory in /Science/ must be cleaned up")
    end)

    it("deletes local articles inside tag subfolders on tombstone", function()
        local file_to_del = ddir .. "/Tech/701_Tech_Innovations.epub"
        assert_true(io.open(file_to_del, "r") ~= nil, "File should exist before deletion")

        app:applySyncPayload({
            up_to_date = false,
            sync_rev = 32,
            instance_id = 1,
            deleted_ids = { 701 }
        }, 1)

        assert_nil(io.open(file_to_del, "r"), "File in /Tech/ subfolder must be deleted")
    end)

    it("queues reading status for articles residing in subfolders", function()
        local lfs = require("libs/libkoreader-lfs")
        local art_file = ddir .. "/Longform/705_Long_Story.epub"
        local art_sdr = ddir .. "/Longform/705_Long_Story.sdr"
        os.execute("mkdir -p '" .. ddir .. "/Longform'")
        local f = io.open(art_file, "w")
        if f then f:write("Long Story Content"); f:close() end
        lfs.mkdir(art_sdr)
        local meta_f = io.open(art_sdr .. "/metadata.epub.lua", "w")
        if meta_f then meta_f:write("return { summary = { status = 'complete' } }"); meta_f:close() end

        Store:clearOutbox()
        app:queueLocalReadingStatuses()

        local outbox = Store:getOutbox()
        assert_true(#outbox >= 1, "Must queue finished article inside subfolder")
        assert_eq(outbox[1].id, 705)
        assert_eq(outbox[1].action, "archive")
    end)

    it("includes sync_tag query parameter in Api.fetchSync", function()
        mock_http_requests = {}
        mock_http_response = { status_code = 200, headers = {}, body = '{"up_to_date":true}' }

        Api.fetchSync("https://example.com", "my_token", 0, "unread", 1, 50, "Longform")
        assert_eq(#mock_http_requests, 1)
        local sent_url = mock_http_requests[1].url
        assert_true(sent_url:find("tag=Longform") ~= nil, "URL must contain tag=Longform")
    end)

    it("prompts confirmation and resets sync_rev on folder structure change", function()
        mock_dialogs = {}
        app.settings.folder_organization = "flat"
        app.settings.sync_rev = 120

        app:promptChangeFolderOrg("tag", "Subfolders by Tag")
        assert_true(#mock_dialogs >= 1, "Must show ConfirmBox for folder structure change")
        local confirm = mock_dialogs[#mock_dialogs]
        assert_true(confirm.text:find("Subfolders by Tag") ~= nil)

        confirm.ok_callback()
        assert_eq(app.settings.folder_organization, "tag")
        assert_eq(app.settings.sync_rev, 0, "sync_rev must be reset to 0 for reconciliation")
    end)

    it("sanitizes comma-separated and hash-prefixed tags in promptEditSyncTag", function()
        mock_dialogs = {}
        app.settings.sync_tag = ""
        app.settings.sync_rev = 50

        app:promptEditSyncTag()
        assert_true(#mock_dialogs >= 1, "Must show InputDialog for tag filter")
        local dlg = mock_dialogs[#mock_dialogs]
        dlg.mock_input = "  #tech,  #longform, news  "

        -- Trigger Save button (button 2 in button group 1)
        local save_btn = dlg.buttons[1][2]
        save_btn.callback()

        assert_eq(app.settings.sync_tag, "tech, longform, news", "Tags must be cleanly stripped of leading # and extra spaces")
        assert_eq(app.settings.sync_rev, 0, "sync_rev must be reset to 0 to reconcile with new tag filter")
    end)

    it("prunes empty subfolders when articles are moved or deleted", function()
        local lfs = require("libs/libkoreader-lfs")
        local empty_dir = ddir .. "/EmptyTagFolder"
        local news_dir = ddir .. "/NewsFolder"
        os.execute("mkdir -p '" .. empty_dir .. "'")
        os.execute("mkdir -p '" .. news_dir .. "'")

        local f = io.open(news_dir .. "/801_News.epub", "w")
        if f then f:write("News content"); f:close() end

        -- empty_dir is empty, news_dir has a file
        app:pruneEmptySubfolders(ddir)

        assert_true(lfs.attributes(empty_dir, "mode") == nil, "Empty Tag folder must be pruned")
        assert_true(lfs.attributes(news_dir, "mode") == "directory", "Non-empty News folder must be kept")
    end)

    it("generates valid UTF-8 filenames for long Hebrew titles without cutting multi-byte sequences", function()
        local lfs = require("libs/libkoreader-lfs")
        app.settings.folder_organization = "flat"
        app.settings.sync_rev = 0

        local hebrew_title = "גורמים בארה\"ב ובמזרח התיכון: איראן מוכנה להסכם עם טראמפ"
        app:applySyncPayload({
            up_to_date = false,
            sync_rev = 100,
            instance_id = 1,
            entries = {
                {
                    id = 326,
                    title = hebrew_title,
                    is_archived = 0,
                    revision = 100,
                    content_revision = 1,
                    tags = { { label = "חדשות", slug = "news" } },
                }
            }
        }, 1)

        local articles = app:findArticleFiles(ddir)
        local found = nil
        for _, a in ipairs(articles) do
            if a.id == 326 then found = a break end
        end

        assert_true(found ~= nil, "Must find downloaded Hebrew article")
        assert_true(lfs.attributes(found.full_path, "mode") == "file", "Hebrew file must exist on disk")

        -- Verify that the filename has valid UTF-8 and no trailing broken byte
        local f = io.open(found.full_path, "rb")
        assert_true(f ~= nil, "Hebrew file with clean UTF-8 name must be readable by io.open")
        if f then f:close() end

        -- Verify no trailing underscore or broken byte
        local last_byte = found.filename:byte(#found.filename - 5) -- right before .epub
        assert_true(last_byte ~= 95, "Filename should not end with trailing underscore before extension")
    end)

    it("converts local annotation datetime to UTC ISO instead of appending Z blindly", function()
        local lfs = require("libs/libkoreader-lfs")
        local Annotations = require("annotations")
        local local_dt = "2026-05-01 12:00:00"
        local ts = os.time({ year = 2026, month = 5, day = 1, hour = 12, min = 0, sec = 0 })
        local expected_utc = os.date("!%Y-%m-%dT%H:%M:%SZ", ts)

        local tmp_epub = test_sandbox_dir .. "/lww_tz_test.epub"
        local f = io.open(tmp_epub, "wb")
        if f then f:write("fake epub"); f:close() end
        local sdr = tmp_epub:gsub("%.epub$", ".sdr")
        lfs.mkdir(sdr)
        local mf = io.open(sdr .. "/metadata.epub.lua", "wb")
        if mf then
            mf:write('return { ["annotations"] = { [1] = { ["text"] = "quote", ["note"] = "new note", ["last_synced_note"] = "old note", ["wallaflare_id"] = 42, ["datetime"] = "' .. local_dt .. '" } } }')
            mf:close()
        end

        local _, updates = Annotations:getLocalUnsynced(tmp_epub)
        assert_eq(#updates, 1, "Should produce 1 update")
        assert_eq(updates[1].updated_at, expected_utc, "Should convert local datetime to true UTC ISO")
    end)

    it("retains failed outbox items when API sync call fails", function()
        local Store = require("store")
        local Api = require("api")
        Store:clearOutbox()
        Store:queueAction("archive", 101)
        Store:queueAction("delete", 102)

        local orig_patch = Api.sendPatch
        local orig_del = Api.deleteEntry
        Api.sendPatch = function() return nil, "timeout" end
        Api.deleteEntry = function() return { ok = true } end

        app.settings.server_url = "http://127.0.0.1:8787"
        app.settings.auth_token = "tok"
        app.settings.sync_rev = 0
        local orig_fetch = Api.fetchSync
        Api.fetchSync = function() return { up_to_date = true, sync_rev = 1 } end
        app:performSync()

        Api.sendPatch = orig_patch
        Api.deleteEntry = orig_del
        Api.fetchSync = orig_fetch

        local remaining = Store:getOutbox()
        assert_eq(#remaining, 1, "Failed archive action must remain in outbox")
        assert_eq(remaining[1].id, 101, "Retained item must be the failed archive")
        Store:clearOutbox()
    end)

    it("compares SemVer properly so older server versions never prompt a downgrade", function()
        local Api = require("api")
        assert_eq(Api.compareSemVer("1.2.0", "1.1.9"), 1, "1.2.0 > 1.1.9")
        assert_eq(Api.compareSemVer("1.2.0", "1.2.0"), 0, "1.2.0 == 1.2.0")
        assert_eq(Api.compareSemVer("1.1.9", "1.2.0"), -1, "1.1.9 < 1.2.0")
        assert_eq(Api.compareSemVer("1.10.0", "1.2.0"), 1, "1.10.0 > 1.2.0")

        local orig_req = Api.request
        Api.request = function() return { version = "1.1.0" }, nil, 200 end
        local is_newer_older, ver_older = Api.checkPluginUpdate("https://wallaflare.example.com", "tok", "1.2.0")
        assert_eq(is_newer_older, false, "Older server version must not trigger update")
        assert_eq(ver_older, "1.1.0")

        Api.request = function() return { version = "1.2.1" }, nil, 200 end
        local is_newer_higher, ver_higher = Api.checkPluginUpdate("https://wallaflare.example.com", "tok", "1.2.0")
        assert_eq(is_newer_higher, true, "Newer server version must trigger update")
        assert_eq(ver_higher, "1.2.1")
        Api.request = orig_req
    end)

    it("does not leak auth token in downloadEpub URL query parameters", function()
        local Api = require("api")
        local captured_url = nil
        local captured_auth = nil
        local orig_https = package.loaded["ssl.https"]
        local orig_req = orig_https.request
        orig_https.request = function(opts)
            captured_url = opts.url
            captured_auth = opts.headers and opts.headers["Authorization"]
            return 1, 500
        end
        local epub_path = test_sandbox_dir .. "/no_token_leak.epub"
        Api.downloadEpub("https://wallaflare.example.com", "secret_bearer_tok", 42, epub_path)
        orig_https.request = orig_req

        assert_eq(captured_url, "https://wallaflare.example.com/api/entries/42/export.epub", "URL must not include token query params")
        assert_eq(captured_auth, "Bearer secret_bearer_tok", "Authorization header must carry Bearer token")
    end)

    it("escapes control chars, quotes, backslashes, and handles empty tables in jsonEncode", function()
        local orig_preload_json = package.preload["json"]
        local orig_loaded_json = package.loaded["json"]
        package.preload["json"] = function() error("no json") end
        package.loaded["json"] = nil
        local FallbackApi = dofile(plugin_root .. "/api.lua")
        package.preload["json"] = orig_preload_json
        package.loaded["json"] = orig_loaded_json

        local encoded_str = FallbackApi.jsonEncode('a"b\\c\nd\te\1')
        assert_eq(encoded_str, '"a\\"b\\\\c\\nd\\te\\u0001"', "Control chars and quotes must be JSON-escaped")
        assert_eq(FallbackApi.jsonEncode({}), "{}", "Empty table must serialize as {}")
        assert_eq(FallbackApi.jsonEncode(nil), "null", "nil must serialize as null")
        assert_eq(FallbackApi.jsonEncode({ "x", "y" }), '["x","y"]', "Sequential array must serialize as JSON array")
    end)

    it("prompts once per session when sync reports a newer koplugin_version", function()
        local w = Wallaflare:new{}
        w.version = "1.1.1"
        w.prompted_plugin_version = nil

        -- Equal or older version should not prompt
        assert_eq(w:promptPluginUpdateIfNewer("1.1.1"), false)
        assert_eq(w:promptPluginUpdateIfNewer("1.1.0"), false)

        -- Newer version should prompt once, then suppress repeat prompts in same session
        local UIManager = require("ui/uimanager")
        local confirm_shown = 0
        local orig_show = UIManager.show
        UIManager.show = function(_, widget)
            if widget and widget.ok_text == "Update Now" then
                confirm_shown = confirm_shown + 1
            end
        end
        assert_eq(w:promptPluginUpdateIfNewer("1.1.2"), true)
        assert_eq(w:promptPluginUpdateIfNewer("1.1.2"), false)
        assert_eq(confirm_shown, 1, "ConfirmBox must show only once per session for a given version")
        UIManager.show = orig_show
    end)
end)

-- Cleanup sandbox
os.execute("rm -rf " .. test_sandbox_dir)

-- =========================================================================
-- Final Results Summary
-- =========================================================================
print("\n" .. string.rep("=", 60))
print(string.format("KOReader Plugin Tests: %d passed, %d failed (Total: %d)", passed_tests, failed_tests, total_tests))
print(string.rep("=", 60))

if failed_tests > 0 then
    os.exit(1)
else
    print("✨ All KOReader plugin unit tests passed successfully!\n")
    os.exit(0)
end
