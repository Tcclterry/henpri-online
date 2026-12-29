// Generated from system/table/list_windows_cn.tbl scenario_click starts.
// Unlocks the game's own SCENARIOS chapter-select pages in the web port.
static const char *const kUnlockRoutesLua = R"lua(
if type(gscr) ~= "table" or type(gscr.vari) ~= "table" then return 0 end
local v = gscr.vari
local names = {
  "d01_c01_1", "d01_c02_1", "d01_c03_1", "d01_c04_1", "d01_c05_1", "d01_c06_1",
  "d01_c07_1", "d01_c08_1", "d02_ik01_1", "d02_ik02_1", "d02_ik03_1", "d02_ik04_1",
  "d02_ik05_1", "d02_ik06_1", "d02_ik07", "d02_ik08_1", "d02_ik09_1", "d02_ik10_1",
  "d02_ik11_1", "d02_ik12_1", "d02_ik13_1", "d03_th01_1", "d03_th02_1", "d03_th03_1",
  "d03_th04_1", "d03_th05_1", "d03_th06_1", "d03_th07_1", "d03_th08_1", "d03_th09_1",
  "d03_th10_1", "d03_th11_1", "d03_th12_1", "d03_th13_1", "d03_th14_1", "d03_th15_1",
  "d03_th16", "d03_th17_1", "d04_nk01_1", "d04_nk02_1", "d04_nk03_1", "d04_nk04_1",
  "d04_nk05_1", "d04_nk06_1", "d04_nk07_1", "d04_nk08_1", "d04_nk09_1", "d04_nk10_1",
  "d04_nk11_1", "d04_nk12_1", "d04_nk13_1", "d04_nk14_1", "d04_nk15_1", "d04_nk16_1",
  "d04_nk17_1", "d04_nk18_1", "d04_nk19_1", "d04_nk20", "d04_nk21_1", "d04_nk22_1",
  "d05_g01_1", "d05_g02_1_1", "d05_g03_1_1", "d05_g04_1_1", "d05_g05_1_1", "d05_g06_1",
  "d05_g07_1", "d05_g08", "d05_g09_1", "d05_g10", "d05_g11_1_1", "d05_g12_1_1",
  "d05_g13", "d09_hy01_1",
}
for _, n in ipairs(names) do v[n] = 1 end
v.scenariosopen = 1; v.chisatoclear = 1; v.noahclear = 1; v.taekaclear = 1; v.shuichiroescape = 1
v.d05_g13 = 1; v.d09_hy01_1 = 1
gscr.scenariosopen = true; gscr.chisatoclear = true; gscr.noahclear = true
gscr.taekaclear = true; gscr.shuichiroescape = true
if type(getBtnInfo) == "function" and type(setBtnStat) == "function" then
  pcall(function()
    if getBtnInfo("bt_select") then setBtnStat("bt_select") end
  end)
end
return 1
)lua";
