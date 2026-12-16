package bot567

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/local"
	"google.golang.org/grpc/status"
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
