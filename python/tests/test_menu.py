import unittest

from bot567 import button, buttons, card, message, wire


class MenuTests(unittest.TestCase):
    def test_resource_and_mixed_buttons_round_trip(self):
        menu = message(
            card("模板", "请选择", resource_key="intro", fields=[("数量", "2")], collapsed=True),
            buttons(("说明", "help"),
                    button("简短", "short", choice_group=1, style=wire.Button.PRIMARY,
                           visited_label="已选", confirm_prompt="选择简短模板？",
                           confirm_text="选择", cancel_text="返回"),
                    button("详细", "long", choice_group=1, style=wire.Button.SECONDARY)),
        )
        info, actions = wire.Message.FromString(menu.SerializeToString()).blocks
        self.assertEqual(info.card, wire.Card(
            title="模板", body="请选择", resource_key="intro", collapsed=True,
            fields=[wire.Field(label="数量", value="2")],
        ))
        help_item, short, long = actions.buttons.items
        self.assertEqual(help_item, wire.Button(label="说明", handler="help"))
        self.assertEqual(help_item, button("说明", "help"))
        self.assertEqual(short, wire.Button(
            label="简短", handler="short", choice_group=1, style=wire.Button.PRIMARY,
            visited_label="已选", confirm_prompt="选择简短模板？", confirm_text="选择", cancel_text="返回",
        ))
        self.assertEqual(long.choice_group, short.choice_group)
        self.assertEqual(long.style, wire.Button.SECONDARY)

    def test_resource_names(self):
        self.assertEqual(card("模板").card, wire.Card(title="模板"))
        key = "a.-_" + "0" * 60
        self.assertEqual(card("模板", resource_key=key).card.resource_key, key)
        for invalid in ("Intro", "1a", "a/b", "a\n", "https://example.org", key + "a"):
            with self.subTest(key=invalid), self.assertRaises(ValueError):
                card("模板", resource_key=invalid)

    def test_confirm_prompt(self):
        self.assertEqual(button("更新", "update", confirm_text="", cancel_text=""), button("更新", "update"))
        for options in ({"confirm_text": "确定"}, {"cancel_text": "返回"},
                        {"confirm_prompt": "", "confirm_text": "确定", "cancel_text": "取消"}):
            with self.subTest(options=options), self.assertRaisesRegex(ValueError, "require confirm_prompt"):
                button("更新", "update", **options)
        for prompt in ("example.org", "打开Example.ORG？", "请访问（a-b.example.cn/path）。"):
            with self.subTest(prompt=prompt), self.assertRaisesRegex(ValueError, "bare domains"):
                button("更新", "update", confirm_prompt=prompt)
        for prompt in ("更新 metadata:v2？", "金额为3.14元，确认吗？", "已完成。继续吗？", "版本 v1.2.3（测试）……"):
            with self.subTest(prompt=prompt):
                self.assertEqual(button("更新", "update", confirm_prompt=prompt).confirm_prompt, prompt)

    def test_button_limits(self):
        item = button("删除", "remove", choice_group=255, style=wire.Button.DANGER,
                      visited_label="选" * 10, confirm_prompt="😀" * 40,
                      confirm_text="确认删除", cancel_text="暂不删除")
        self.assertEqual(item.choice_group, 255)
        self.assertEqual(item.confirm_prompt, "😀" * 40)
        for options in (
            {"choice_group": -1}, {"choice_group": 256}, {"choice_group": 1.5},
            {"style": 4}, {"visited_label": "选" * 11}, {"confirm_prompt": "😀" * 41},
            {"confirm_prompt": "打开 HTTPS://example.org？"}, {"confirm_prompt": "联系 mailto:a@b.co"},
            {"confirm_prompt": "删除？", "confirm_text": "确" * 5},
            {"confirm_prompt": "删除？", "cancel_text": "消" * 5},
        ):
            with self.subTest(options=options), self.assertRaises(ValueError):
                button("删除", "remove", **options)
