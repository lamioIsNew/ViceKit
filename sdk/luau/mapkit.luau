--!nocheck
-- MapKit Luau binding. MapKit.<method>(argsTable) -> host API "map.<method>".
MapKit = setmetatable({}, {
    __index = function(_, key)
        return function(args)
            return ViceKit.call("map." .. tostring(key), args or {})
        end
    end,
})
MapKit.KIT = "map"
MapKit.VERSION = "0.1.0"
