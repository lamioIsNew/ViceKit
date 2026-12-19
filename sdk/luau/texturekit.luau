--!nocheck
-- TextureKit Luau binding. TextureKit.<method>(argsTable) -> host API "texture.<method>".
TextureKit = setmetatable({}, {
    __index = function(_, key)
        return function(args)
            return ViceKit.call("texture." .. tostring(key), args or {})
        end
    end,
})
TextureKit.KIT = "texture"
TextureKit.VERSION = "0.1.0"
