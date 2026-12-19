--!nocheck
-- PhoneKit Luau binding. Every PhoneKit.* call maps to the whitelisted host
-- API "phone.<method>" and is checked by RuntimeAgent + CommandBus permissions.
-- Example: PhoneKit.openApp({ appId = "messages" }); PhoneKit.getState()
PhoneKit = setmetatable({}, {
    __index = function(_, key)
        return function(args)
            return ViceKit.call("phone." .. tostring(key), args or {})
        end
    end,
})
PhoneKit.KIT = "phone"
PhoneKit.VERSION = "0.1.0"
