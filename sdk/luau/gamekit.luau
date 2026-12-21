--!nocheck
-- GameKit Luau binding. GameKit.<method>(argsTable) -> host API "game.<method>".
GameKit = setmetatable({}, {
    __index = function(_, key)
        return function(args)
            return ViceKit.call("game." .. tostring(key), args or {})
        end
    end,
})
GameKit.KIT = "game"
GameKit.VERSION = "0.1.0"
