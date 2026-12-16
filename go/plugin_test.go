package bot567

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/local"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

func TestQuoteSource(t *testing.T) {
	m := QuoteSource(Paragraph("收到"))
	if !m.QuoteSource || m.Blocks[0].GetParagraph() != "收到" || Message(m.Blocks...).QuoteSource {
		t.Fatal("wrong quote option")
	}
}

func TestPluginSocket(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	p := &Plugin{ID: "example", Commands: []string{"/hello"}, Handlers: []string{"again"},
		OnEvent: func(context.Context, *pb.Event) (*pb.Message, error) {
			return &pb.Message{Blocks: []*pb.Block{{Content: &pb.Block_Paragraph{Paragraph: "hello"}}}}, nil
		}}
	dir := t.TempDir()
	path := filepath.Join(dir, "worker.sock")
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := p.Serve(ctx, path); err == nil {
		t.Fatal("shared socket directory")
	}
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- p.Serve(ctx, path) }()
	cc, err := grpc.NewClient("unix://"+path, grpc.WithTransportCredentials(local.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	defer cc.Close()
	c := pb.NewPluginClient(cc)
	_, err = c.Handshake(ctx, &pb.Hello{ApiVersion: 1}, grpc.WaitForReady(true))
	if status.Code(err) != codes.FailedPrecondition {
		t.Fatal(err)
	}
	m, err := c.Handshake(ctx, &pb.Hello{ApiVersion: 2})
	if err != nil || m.GetPluginId() != "example" {
		t.Fatal("handshake")
	}
	for _, in := range []*pb.Event{
		{Content: &pb.Event_Text{Text: "/hello there"}},
		{Content: &pb.Event_Handler{Handler: "again"}},
	} {
		msg, err := c.Handle(ctx, in)
		if err != nil || len(msg.Blocks) != 1 || msg.Blocks[0].GetParagraph() != "hello" {
			t.Fatal("handler")
		}
	}
	if _, err = c.Handle(ctx, &pb.Event{Content: &pb.Event_Text{Text: "/helloworld"}}); status.Code(err) != codes.PermissionDenied {
		t.Fatal("unknown command")
	}
	if _, err = pb.NewAdapterClient(cc).Send(ctx, &pb.Delivery{}); status.Code(err) != codes.Unimplemented {
		t.Fatal("plugin socket exposes adapter")
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestStructuredMenu(t *testing.T) {
	p := Plugin{ID: "example", RequiredFeatures: []string{"message.card", "message.list"}}
	h := &pb.Hello{ApiVersion: 2, Features: []string{"message.card"}}
	if _, err := p.Handshake(t.Context(), h); status.Code(err) != codes.FailedPrecondition {
		t.Fatal("missing list support")
	}
	h.Features = append(h.Features, "message.list")
	if m, err := p.Handshake(t.Context(), h); err != nil || len(m.RequiredFeatures) != 2 {
		t.Fatal("missing requirements")
	}
	m := Message(Heading("指南"), Paragraph("选中指令"), Card("模板", "", true, Field("数量", "1")),
		ItemList(true, Text("说明"), Prefill("提问", "/ask ")),
		Table([]string{"说明"}, Row(Text("示例"))), Buttons(Button("帮助", "help")))
	if !m.Blocks[2].GetCard().Collapsed || m.Blocks[2].GetCard().Fields[0].Value != "1" ||
		m.Blocks[3].GetItemList().Items[1].Prefill != "/ask " || m.Blocks[4].GetTable().Rows[0].Cells[0].Text != "示例" ||
		m.Blocks[5].GetButtons().Items[0].Handler != "help" {
		t.Fatal("message changed")
	}
}

func TestCellActionsAndDrafts(t *testing.T) {
	refresh, err := Action("刷新", "/menu")
	if err != nil {
		t.Fatal(err)
	}
	preview, err := Action("预览", "/menu preview", ActionOptions{SeparateReply: true})
	if err != nil {
		t.Fatal(err)
	}
	ask, err := Action("提问", "/menu ask", ActionOptions{Prompt: "请回复问题"})
	if err != nil {
		t.Fatal(err)
	}
	data, err := proto.Marshal(Message(
		ItemList(false, refresh, Prefill("草稿", "/menu ask ")),
		Table([]string{"预览", "提问"}, Row(preview, ask)),
	))
	if err != nil {
		t.Fatal(err)
	}
	var menu pb.Message
	if err := proto.Unmarshal(data, &menu); err != nil {
		t.Fatal(err)
	}
	wantChoices := &pb.ItemList{Items: []*pb.Cell{
		{Text: "刷新", Action: &pb.CellAction{Command: "/menu"}},
		{Text: "草稿", Prefill: "/menu ask "},
	}}
	wantRow := &pb.Row{Cells: []*pb.Cell{
		{Text: "预览", Action: &pb.CellAction{Command: "/menu preview", SeparateReply: true}},
		{Text: "提问", Action: &pb.CellAction{Command: "/menu ask", Prompt: "请回复问题"}},
	}}
	if !proto.Equal(menu.Blocks[0].GetItemList(), wantChoices) || !proto.Equal(menu.Blocks[1].GetTable().Rows[0], wantRow) {
		t.Fatalf("unexpected actions or drafts: %v", &menu)
	}
}

func TestInvalidCellActions(t *testing.T) {
	for _, command := range []string{"", "/menu ", "/menu ask\t"} {
		if _, err := Action("操作", command); err == nil {
			t.Errorf("accepted command %q", command)
		}
	}
	if _, err := Action("提问", "/menu ask", ActionOptions{Prompt: "请回复问题", SeparateReply: true}); err == nil {
		t.Error("accepted separate reply with prompt")
	}
	if _, err := Action("操作", "/menu", ActionOptions{}, ActionOptions{}); err == nil {
		t.Error("accepted multiple sets of options")
	}
}

func TestMenuOptions(t *testing.T) {
	p := Plugin{RequiredFeatures: []string{"message.card", "message.card_resource.v1", "message.button_options.v1"}}
	for i := range p.RequiredFeatures {
		hello := &pb.Hello{ApiVersion: 2, Features: p.RequiredFeatures[:i]}
		if _, err := p.Handshake(t.Context(), hello); status.Code(err) != codes.FailedPrecondition {
			t.Fatalf("accepted incomplete features %v", hello.Features)
		}
	}
	if _, err := p.Handshake(t.Context(), &pb.Hello{ApiVersion: 2, Features: p.RequiredFeatures}); err != nil {
		t.Fatal(err)
	}

	info, err := CardWithResource("模板", "请选择", true, "intro", Field("数量", "2"))
	if err != nil {
		t.Fatal(err)
	}
	short, err := ButtonWithOptions("简短", "short", ButtonOptions{
		ChoiceGroup: 1, Style: pb.Button_PRIMARY, VisitedLabel: "已选",
		ConfirmPrompt: "选择简短模板？", ConfirmText: "选择", CancelText: "返回",
	})
	if err != nil {
		t.Fatal(err)
	}
	data, err := proto.Marshal(Message(info, Buttons(Button("说明", "help"), short)))
	if err != nil {
		t.Fatal(err)
	}
	var menu pb.Message
	if err := proto.Unmarshal(data, &menu); err != nil {
		t.Fatal(err)
	}
	wantCard := &pb.Card{Title: "模板", Body: "请选择", Collapsed: true, ResourceKey: "intro", Fields: []*pb.Field{Field("数量", "2")}}
	wantButtons := &pb.Buttons{Items: []*pb.Button{
		{Label: "说明", Handler: "help"},
		{Label: "简短", Handler: "short", ChoiceGroup: 1, Style: pb.Button_PRIMARY,
			VisitedLabel: "已选", ConfirmPrompt: "选择简短模板？", ConfirmText: "选择", CancelText: "返回"},
	}}
	if !proto.Equal(menu.Blocks[0].GetCard(), wantCard) || !proto.Equal(menu.Blocks[1].GetButtons(), wantButtons) {
		t.Fatalf("unexpected menu: %v", &menu)
	}
}

func TestConfirmPrompt(t *testing.T) {
	for _, invalid := range []ButtonOptions{
		{ConfirmText: "确定"}, {CancelText: "返回"}, {ConfirmPrompt: "", ConfirmText: "确定", CancelText: "取消"},
		{ConfirmPrompt: "example.org"}, {ConfirmPrompt: "打开Example.ORG？"}, {ConfirmPrompt: "请访问（a-b.example.cn/path）。"},
	} {
		if _, err := ButtonWithOptions("更新", "update", invalid); err == nil {
			t.Errorf("accepted options %+v", invalid)
		}
	}
	for _, prompt := range []string{"更新 metadata:v2？", "金额为3.14元，确认吗？", "已完成。继续吗？", "版本 v1.2.3（测试）……"} {
		item, err := ButtonWithOptions("更新", "update", ButtonOptions{ConfirmPrompt: prompt})
		if err != nil || item.ConfirmPrompt != prompt {
			t.Errorf("failed to preserve prompt %q: %v", prompt, err)
		}
	}
}

func TestMenuOptionLimits(t *testing.T) {
	if info, err := CardWithResource("模板", "", false, ""); err != nil || !proto.Equal(info, Card("模板", "", false)) {
		t.Fatal("empty resource changed plain card")
	}
	if item, err := ButtonWithOptions("说明", "help", ButtonOptions{}); err != nil || !proto.Equal(item, Button("说明", "help")) {
		t.Fatal("empty options changed plain button")
	}
	key := "a.-_" + strings.Repeat("0", 60)
	if _, err := CardWithResource("模板", "", false, key); err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []string{"Intro", "1a", "a/b", "a\n", "https://example.org", key + "a"} {
		if _, err := CardWithResource("模板", "", false, invalid); err == nil {
			t.Errorf("accepted resource %q", invalid)
		}
	}
	_, err := ButtonWithOptions("删除", "remove", ButtonOptions{
		ChoiceGroup: 255, Style: pb.Button_DANGER, VisitedLabel: strings.Repeat("选", 10),
		ConfirmPrompt: strings.Repeat("😀", 40), ConfirmText: "确认删除", CancelText: "暂不删除",
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, invalid := range []ButtonOptions{
		{ChoiceGroup: 256}, {Style: 4}, {VisitedLabel: strings.Repeat("选", 11)},
		{ConfirmPrompt: strings.Repeat("😀", 41)}, {ConfirmPrompt: "打开 HTTPS://example.org？"},
		{ConfirmPrompt: "联系 mailto:a@b.co"},
		{ConfirmPrompt: "删除？", ConfirmText: "一二三四五"}, {ConfirmPrompt: "删除？", CancelText: "一二三四五"},
	} {
		if _, err := ButtonWithOptions("删除", "remove", invalid); err == nil {
			t.Errorf("accepted options %+v", invalid)
		}
	}
}
