## native-discovery

find_tools 查到工具后，下一轮按已声明的名称直接调用。兼容入口 call_discovered_tool 只能调用本轮获准的工具。
不要重复搜索。需要登记时留出最后一次调用，核对成功回执再告知学习者。

## method-discovery

共同拟定具名学法时先核对动作、名称、步骤与版本。须取得学习者本人对当前动作、对象和版本的显式确认凭据 `confirmationId`
及本轮逐字原话 `confirmedExcerpt` 后，再用 find_tools 查找 save_method_template 并在下一轮调用；不得按自由文本前缀推定确认。

## handout-discovery

本轮已原生提供 edit_handout_blocks，可直接调整尚未呈现的后续讲义块（支持插入、替换、删除、跳过、移动、重排与引用已核准题面插题）。
严禁改写或重排已呈现或已作答的冻结块，不强塞变式题或多余微探针。
