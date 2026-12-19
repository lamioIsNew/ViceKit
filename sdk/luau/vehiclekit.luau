--!nocheck
-- VehicleKit Luau binding. VehicleKit.<method>(argsTable) -> host API "vehicle.<method>".
VehicleKit = setmetatable({}, {
    __index = function(_, key)
        return function(args)
            return ViceKit.call("vehicle." .. tostring(key), args or {})
        end
    end,
})
VehicleKit.KIT = "vehicle"
VehicleKit.VERSION = "0.1.0"
