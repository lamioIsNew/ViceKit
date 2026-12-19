--!nocheck
-- CameraKit Luau binding. CameraKit.<method>(argsTable) -> host API "camera.<method>".
CameraKit = setmetatable({}, {
    __index = function(_, key)
        return function(args)
            return ViceKit.call("camera." .. tostring(key), args or {})
        end
    end,
})
CameraKit.KIT = "camera"
CameraKit.VERSION = "0.1.0"
