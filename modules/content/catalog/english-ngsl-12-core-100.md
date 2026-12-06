# NGSL 1.2 首批 100 词

`english-ngsl-12-core-100.json` 收录 NGSL 1.2 的 SFI 排名 1 至 100、简明英文释义和一条含该词的例句，可从空学习记录读取。词库版本为 2，词条以词形为键，排名仅决定本词表中的顺序。原始专有大小写保留。

来源为 Charles Browne、Brent Culligan 和 Joseph Phillips 的 [New General Service List 1.2](https://www.newgeneralservicelist.com/new-general-service-list)，许可为 [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)；本数据集同样采用该许可。

- [NGSL 1.2 with basic statistics](https://www.newgeneralservicelist.com/s/NGSL_12_stats.csv) · SHA-256 `2098bab8955a120a9766c6282a51d7d578c6cb0a7d946600d2ffb73ba25a0b44`
- [NGSL 1.2 list with definitions in easy English](https://www.newgeneralservicelist.com/s/NGSL_12_with_English_definitions.xlsx) · SHA-256 `27f8bb4e0948719ffef01a42de0f9e01089b78a12bd576b480d5f14df5e3341c`

取排名表前 100 行，通过忽略大小写的词形匹配释义表，整理为 JSON。`he` 的释义已校订为主格代词。词条提供一条主要用法提示。

## 例句

官方表不含例句。`example` 字段是本项目为每个词头新写的单句例句（每句都以完整单词形式包含该词头），随本数据集一并以 CC BY-SA 4.0 发布，不来自任何第三方例句库。词头释义为单一主要义项，不覆盖多义词的全部用法。
