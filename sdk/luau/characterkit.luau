--!nocheck
-- CharacterKit Luau binding. CharacterKit.<method>(argsTable) -> host API "character.<method>".
CharacterKit = setmetatable({}, {
    __index = function(_, key)
        return function(args)
            return ViceKit.call("character." .. tostring(key), args or {})
        end
    end,
})
CharacterKit.KIT = "character"
CharacterKit.VERSION = "0.1.0"
