if .tag_name != $tag or (.draft | type) != "boolean" or (.assets | type) != "array" then
  error("Invalid release response for " + $tag)
else
  .draft == false and any(.assets[]; .name == $jar and .state == "uploaded" and (.size | type) == "number" and .size > 0)
end | tostring
