// ViceKit native Luau host.
// A small, dependency-light embedding of the official Luau VM. One process hosts
// exactly one mod VM. Host calls are marshalled as JSON lines to the parent
// (core/vm/luau-process-vm.js), which owns permissions and the command bus.
//
// Security properties enforced here (defence in depth, parent enforces too):
//   * no os/io/debug/dofile/loadfile/loadstring/getfenv/setfenv/newproxy globals
//   * hard heap ceiling via a custom lua_Alloc
//   * deterministic instruction-budget interruption via lua_Callbacks::interrupt
//   * no file system, process or network APIs are linked into the Luau globals

#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif

#include "Luau/Compiler.h"
#include "lua.h"
#include "lualib.h"

#include "../../../third_party/json/json.hpp"

#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <io.h>
#include <iostream>
#include <string>
#include <vector>

using json = nlohmann::json;

namespace
{
struct AllocState
{
    size_t used = 0;
    size_t peak = 0;
    size_t limit = 16 * 1024 * 1024;
    size_t failures = 0;
};

struct HostContext
{
    AllocState alloc;
    lua_State* L = nullptr;
    long long ticks = 0;
    long long budget = 100000;
    bool interrupted = false;
    bool budget_armed = false;
    int call_seq = 0;
    size_t log_bytes = 0;
    std::vector<std::string> logs;
    std::string chunk_name;
};

HostContext* g_ctx = nullptr;

void* limitedAlloc(void* ud, void* ptr, size_t osize, size_t nsize)
{
    AllocState* a = static_cast<AllocState*>(ud);
    if (nsize == 0)
    {
        if (ptr)
        {
            a->used = (a->used >= osize) ? a->used - osize : 0;
            std::free(ptr);
        }
        return nullptr;
    }

    size_t old = ptr ? osize : 0;
    if (nsize > old && a->used + (nsize - old) > a->limit)
    {
        a->failures++;
        return nullptr;
    }

    void* next = std::realloc(ptr, nsize);
    if (!next)
    {
        a->failures++;
        return nullptr;
    }

    a->used = a->used - std::min(a->used, old) + nsize;
    if (a->used > a->peak)
        a->peak = a->used;
    return next;
}

void interruptCallback(lua_State* L, int /*gc*/)
{
    HostContext* c = static_cast<HostContext*>(lua_callbacks(L)->userdata);
    if (!c || !c->budget_armed)
        return;

    c->ticks++;
    if (c->ticks > c->budget && !c->interrupted)
    {
        c->interrupted = true;
        luaL_error(L, "VK_E_BUDGET: instruction budget exceeded (%lld safepoint ticks)", c->budget);
    }
}

int capturePrint(lua_State* L)
{
    HostContext* c = static_cast<HostContext*>(lua_callbacks(L)->userdata);
    int n = lua_gettop(L);
    std::string line;
    for (int i = 1; i <= n; i++)
    {
        size_t len = 0;
        const char* s = luaL_tolstring(L, i, &len);
        if (i > 1)
            line += "\t";
        line.append(s, len);
        lua_pop(L, 1);
    }

    if (c)
    {
        const size_t maxLogs = 256;
        const size_t maxBytes = 64 * 1024;
        if (c->logs.size() < maxLogs && c->log_bytes + line.size() <= maxBytes)
        {
            c->logs.push_back(line);
            c->log_bytes += line.size();
        }
    }
    return 0;
}

void writeLine(const json& value)
{
    std::string out = value.dump(-1, ' ', false, json::error_handler_t::replace);
    out.push_back('\n');
    std::fwrite(out.data(), 1, out.size(), stdout);
    std::fflush(stdout);
}

bool readLine(std::string& out)
{
    out.clear();
    int ch = 0;
    bool any = false;
    while ((ch = std::fgetc(stdin)) != EOF)
    {
        any = true;
        if (ch == '\n')
            break;
        if (ch != '\r')
            out.push_back(static_cast<char>(ch));
    }
    return any;
}

void removeGlobal(lua_State* L, const char* name)
{
    lua_pushnil(L);
    lua_setglobal(L, name);
}

int hostCall(lua_State* L)
{
    HostContext* c = static_cast<HostContext*>(lua_callbacks(L)->userdata);
    const char* method = luaL_checkstring(L, 1);
    const char* argsText = luaL_optstring(L, 2, "[]");

    if (!c)
    {
        luaL_error(L, "VK_E_VM: host context missing");
        return 0;
    }

    json args;
    try
    {
        args = json::parse(argsText);
    }
    catch (const std::exception& e)
    {
        lua_pushstring(L, "{\"ok\":false,\"error\":{\"code\":\"VK_E_ARGS\",\"message\":\"invalid host-call arguments JSON\"}}");
        return 1;
    }
    if (!args.is_array())
        args = json::array({args});

    int seq = ++c->call_seq;
    json request;
    request["type"] = "host_call";
    request["seq"] = seq;
    request["method"] = method;
    request["args"] = args;
    writeLine(request);

    std::string line;
    if (!readLine(line) || line.empty())
    {
        lua_pushstring(L, "{\"ok\":false,\"error\":{\"code\":\"VK_E_HOST_CLOSED\",\"message\":\"host closed stdin\"}}");
        return 1;
    }

    json envelope;
    try
    {
        json response = json::parse(line);
        if (response.value("type", "") != "host_result" || response.value("seq", 0) != seq)
        {
            envelope = {{"ok", false}, {"error", {{"code", "VK_E_PROTOCOL"}, {"message", "host_result seq/type mismatch"}}}};
        }
        else
        {
            envelope["ok"] = response.value("ok", false);
            if (response.contains("value"))
                envelope["value"] = response["value"];
            if (response.contains("error"))
                envelope["error"] = response["error"];
        }
    }
    catch (const std::exception& e)
    {
        envelope = {{"ok", false}, {"error", {{"code", "VK_E_PROTOCOL"}, {"message", std::string("invalid host response: ") + e.what()}}}};
    }

    std::string text = envelope.dump(-1, ' ', false, json::error_handler_t::replace);
    lua_pushlstring(L, text.data(), text.size());
    return 1;
}

void pushJson(lua_State* L, const json& value, int depth = 0)
{
    if (depth > 48)
    {
        lua_pushnil(L);
        return;
    }

    if (value.is_null())
    {
        lua_pushnil(L);
    }
    else if (value.is_boolean())
    {
        lua_pushboolean(L, value.get<bool>());
    }
    else if (value.is_number())
    {
        lua_pushnumber(L, value.get<double>());
    }
    else if (value.is_string())
    {
        const std::string s = value.get<std::string>();
        lua_pushlstring(L, s.data(), s.size());
    }
    else if (value.is_array())
    {
        lua_createtable(L, static_cast<int>(value.size()), 0);
        int i = 1;
        for (const auto& item : value)
        {
            pushJson(L, item, depth + 1);
            lua_rawseti(L, -2, i++);
        }
    }
    else if (value.is_object())
    {
        lua_createtable(L, 0, static_cast<int>(value.size()));
        for (auto it = value.begin(); it != value.end(); ++it)
        {
            const std::string key = it.key();
            lua_pushlstring(L, key.data(), key.size());
            pushJson(L, it.value(), depth + 1);
            lua_rawset(L, -3);
        }
    }
    else
    {
        lua_pushnil(L);
    }
}

json luaToJson(lua_State* L, int index, int depth = 0)
{
    if (depth > 24)
        return nullptr;

    index = (index < 0 && index > LUA_REGISTRYINDEX) ? lua_gettop(L) + index + 1 : index;
    switch (lua_type(L, index))
    {
    case LUA_TNIL:
        return nullptr;
    case LUA_TBOOLEAN:
        return static_cast<bool>(lua_toboolean(L, index));
    case LUA_TNUMBER:
        return lua_tonumber(L, index);
    case LUA_TSTRING:
    {
        size_t len = 0;
        const char* s = lua_tolstring(L, index, &len);
        return std::string(s, len);
    }
    case LUA_TTABLE:
    {
        // Array if every key is a consecutive integer 1..n.
        bool isArray = true;
        int maxIndex = 0;
        int count = 0;
        lua_pushnil(L);
        while (lua_next(L, index) != 0)
        {
            if (lua_type(L, -2) == LUA_TNUMBER)
            {
                double k = lua_tonumber(L, -2);
                int ik = static_cast<int>(k);
                if (static_cast<double>(ik) == k && ik >= 1)
                    maxIndex = std::max(maxIndex, ik);
                else
                    isArray = false;
            }
            else
            {
                isArray = false;
            }
            count++;
            lua_pop(L, 1);
        }

        if (isArray && count == maxIndex)
        {
            json arr = json::array();
            for (int i = 1; i <= maxIndex; i++)
            {
                lua_rawgeti(L, index, i);
                arr.push_back(luaToJson(L, -1, depth + 1));
                lua_pop(L, 1);
            }
            return arr;
        }

        json obj = json::object();
        lua_pushnil(L);
        while (lua_next(L, index) != 0)
        {
            std::string key;
            if (lua_type(L, -2) == LUA_TSTRING)
            {
                size_t len = 0;
                const char* s = lua_tolstring(L, -2, &len);
                key.assign(s, len);
            }
            else if (lua_type(L, -2) == LUA_TNUMBER)
            {
                lua_pushvalue(L, -2);
                key = lua_tostring(L, -1);
                lua_pop(L, 1);
            }
            else
            {
                lua_pop(L, 1);
                continue;
            }
            obj[key] = luaToJson(L, -1, depth + 1);
            lua_pop(L, 1);
        }
        return obj;
    }
    default:
        return nullptr;
    }
}

bool openSelectedLibraries(lua_State* L)
{
    struct Lib
    {
        const char* name;
        lua_CFunction fn;
    };
    static const Lib libs[] = {
        {"", luaopen_base},
        {LUA_COLIBNAME, luaopen_coroutine},
        {LUA_TABLIBNAME, luaopen_table},
        {LUA_STRLIBNAME, luaopen_string},
        {LUA_MATHLIBNAME, luaopen_math},
        {LUA_UTF8LIBNAME, luaopen_utf8},
        {LUA_BITLIBNAME, luaopen_bit32},
        {LUA_BUFFERLIBNAME, luaopen_buffer},
        {LUA_VECLIBNAME, luaopen_vector},
    };

    for (const Lib& lib : libs)
    {
        lua_pushcfunction(L, lib.fn, nullptr);
        lua_pushstring(L, lib.name);
        if (lua_pcall(L, 1, 0, 0) != 0)
        {
            std::string err = lua_tostring(L, -1) ? lua_tostring(L, -1) : "library init failed";
            lua_pop(L, 1);
            writeLine({{"type", "log"}, {"level", "error"}, {"message", err}});
            return false;
        }
    }

    // Explicitly strip capability-adjacent base functions. We never opened os, io,
    // debug, package, require or class libraries in the first place.
    static const char* denied[] = {
        "getfenv", "setfenv", "newproxy", "gcinfo", "loadstring", "load", "dofile",
        "loadfile", "require", "collectgarbage", "os", "io", "debug", "package", "warn",
    };
    for (const char* name : denied)
        removeGlobal(L, name);

    lua_pushcfunction(L, capturePrint, nullptr);
    lua_setglobal(L, "print");
    lua_pushcfunction(L, hostCall, nullptr);
    lua_setglobal(L, "__vicekit_host_call");

    return true;
}

json errorInfo(lua_State* L, int status)
{
    std::string message = lua_tostring(L, -1) ? lua_tostring(L, -1) : "unknown Luau error";
    lua_pop(L, 1);
    std::string code = "VK_E_SCRIPT";
    if (status == LUA_ERRMEM || message.find("not enough memory") != std::string::npos)
        code = "VK_E_MEMORY";
    else if (message.find("VK_E_BUDGET") != std::string::npos)
        code = "VK_E_BUDGET";
    else if (status == LUA_ERRSYNTAX || message.find("SyntaxError") != std::string::npos || message.find("CompileError") != std::string::npos)
        code = "VK_E_COMPILE";
    return {{"code", code}, {"message", message}, {"status", status}};
}

void appendTraces(lua_State* L, HostContext* c)
{
    lua_Debug ar;
    int level = 0;
    while (level < 12 && lua_getinfo(L, level, "sln", &ar))
    {
        std::string frame = "  at ";
        frame += ar.short_src ? ar.short_src : "?";
        if (ar.currentline > 0)
            frame += ":" + std::to_string(ar.currentline);
        if (ar.name)
            frame += " (" + std::string(ar.name) + ")";
        if (c->log_bytes + frame.size() <= 64 * 1024 && c->logs.size() < 256)
        {
            c->logs.push_back(frame);
            c->log_bytes += frame.size();
        }
        level++;
    }
}

json handleInit(const json& req)
{
    if (g_ctx)
    {
        if (g_ctx->L)
            lua_close(g_ctx->L);
        delete g_ctx;
        g_ctx = nullptr;
    }

    HostContext* c = new HostContext();
    size_t memoryBytes = req.value("memory_bytes", static_cast<size_t>(16 * 1024 * 1024));
    if (memoryBytes < 512 * 1024)
        memoryBytes = 512 * 1024;
    c->alloc.limit = memoryBytes;
    c->chunk_name = req.value("name", std::string("mod"));
    c->L = lua_newstate(limitedAlloc, &c->alloc);
    if (!c->L)
    {
        delete c;
        return {{"ok", false}, {"error", {{"code", "VK_E_MEMORY"}, {"message", "cannot create Luau state within memory limit"}}}};
    }
    g_ctx = c;

    lua_callbacks(c->L)->userdata = c;
    lua_callbacks(c->L)->interrupt = interruptCallback;

    if (!openSelectedLibraries(c->L))
    {
        return {{"ok", false}, {"error", {{"code", "VK_E_VM"}, {"message", "failed to open selected Luau libraries"}}}};
    }

    return {{"ok", true},
            {"value", {{"memory_limit", c->alloc.limit}, {"memory_used", c->alloc.used}, {"luau", "0.751"}}}};
}

json handleLoad(const json& req)
{
    HostContext* c = g_ctx;
    if (!c || !c->L)
        return {{"ok", false}, {"error", {{"code", "VK_E_STATE"}, {"message", "VM not initialised"}}}};

    const std::string source = req.value("source", std::string());
    const std::string chunk = req.value("chunk", c->chunk_name + ".vck");
    long long budget = req.value("budget", static_cast<long long>(200000));

    Luau::CompileOptions options;
    options.optimizationLevel = 1;
    options.debugLevel = 1;
    options.typeInfoLevel = 1;

    c->logs.clear();
    c->log_bytes = 0;
    c->ticks = 0;
    c->budget = budget;
    c->interrupted = false;
    c->budget_armed = true;

    std::string bytecode = Luau::compile(source, options);
    int status = luau_load(c->L, chunk.c_str(), bytecode.data(), bytecode.size(), 0);
    const bool loadFailed = status != 0;
    if (!loadFailed)
        status = lua_pcall(c->L, 0, 0, 0);

    c->budget_armed = false;

    json out;
    out["ok"] = status == 0;
    out["logs"] = c->logs;
    out["stats"] = {{"memory_used", c->alloc.used}, {"memory_peak", c->alloc.peak}, {"memory_limit", c->alloc.limit},
                    {"safepoint_ticks", c->ticks}, {"budget", budget}};
    if (status != 0)
    {
        appendTraces(c->L, c);
        out["error"] = errorInfo(c->L, status);
        if (loadFailed && status != LUA_ERRMEM)
            out["error"]["code"] = "VK_E_COMPILE";
        out["logs"] = c->logs;
    }
    return out;
}

json handleCall(const json& req)
{
    HostContext* c = g_ctx;
    if (!c || !c->L)
        return {{"ok", false}, {"error", {{"code", "VK_E_STATE"}, {"message", "VM not initialised"}}}};

    const std::string exportName = req.value("export", std::string("on_tick"));
    long long budget = req.value("budget", static_cast<long long>(100000));
    const json args = req.value("args", json::array());

    c->logs.clear();
    c->log_bytes = 0;
    c->ticks = 0;
    c->budget = budget;
    c->interrupted = false;

    int base = lua_gettop(c->L);
    lua_getglobal(c->L, exportName.c_str());
    if (!lua_isfunction(c->L, -1))
    {
        lua_settop(c->L, base);
        return {{"ok", false}, {"error", {{"code", "VK_E_NO_EXPORT"}, {"message", "export not found: " + exportName}}}, {"logs", c->logs}};
    }

    int nargs = 0;
    if (args.is_array())
    {
        for (const auto& arg : args)
        {
            pushJson(c->L, arg);
            nargs++;
        }
    }
    else if (!args.is_null())
    {
        pushJson(c->L, args);
        nargs = 1;
    }

    c->budget_armed = true;
    int status = lua_pcall(c->L, nargs, 1, 0);
    c->budget_armed = false;

    json out;
    out["ok"] = status == 0;
    out["logs"] = c->logs;
    out["stats"] = {{"memory_used", c->alloc.used}, {"memory_peak", c->alloc.peak}, {"memory_limit", c->alloc.limit},
                    {"safepoint_ticks", c->ticks}, {"budget", budget}, {"alloc_failures", c->alloc.failures}};
    if (status == 0)
    {
        out["value"] = luaToJson(c->L, -1);
    }
    else
    {
        appendTraces(c->L, c);
        out["error"] = errorInfo(c->L, status);
        out["logs"] = c->logs;
    }
    lua_settop(c->L, base);
    return out;
}

json handleShutdown()
{
    if (g_ctx)
    {
        if (g_ctx->L)
            lua_close(g_ctx->L);
        delete g_ctx;
        g_ctx = nullptr;
    }
    return {{"ok", true}};
}
} // namespace

int main()
{
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    std::ios::sync_with_stdio(false);

    std::string line;
    while (readLine(line))
    {
        if (line.empty())
            continue;

        json req;
        try
        {
            req = json::parse(line);
        }
        catch (const std::exception& e)
        {
            writeLine({{"type", "done"}, {"id", 0}, {"ok", false}, {"error", {{"code", "VK_E_PROTOCOL"}, {"message", e.what()}}}});
            continue;
        }

        std::string op = req.value("op", std::string());
        json result;
        if (op == "init")
            result = handleInit(req);
        else if (op == "load")
            result = handleLoad(req);
        else if (op == "call")
            result = handleCall(req);
        else if (op == "shutdown")
        {
            result = handleShutdown();
            result["type"] = "done";
            result["id"] = req.value("id", 0);
            writeLine(result);
            return 0;
        }
        else
            result = {{"ok", false}, {"error", {{"code", "VK_E_PROTOCOL"}, {"message", "unknown op: " + op}}}};

        result["type"] = "done";
        result["id"] = req.value("id", 0);
        writeLine(result);
    }

    handleShutdown();
    return 0;
}
