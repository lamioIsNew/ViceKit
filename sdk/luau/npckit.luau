--!nocheck
-- NPCKit Luau binding. NPCKit.<method>(argsTable) -> host API "npc.<method>".
NPCKit = setmetatable({}, {
  __index = function(_, key)
    return function(args)
      return ViceKit.call("npc." .. tostring(key), args or {})
    end
  end,
})
NPCKit.KIT = "npc"
NPCKit.VERSION = "0.1.0"
