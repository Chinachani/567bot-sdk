// Command adapter serves synthetic events on a private Unix socket.
// Usage: go run ./examples/adapter [-bot ID] [-image] /absolute/private/adapter.sock
package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"flag"
	"image"
	"image/png"
	"io"
	"log"
	"os"
	"os/signal"
	"strings"
	"sync/atomic"
	"syscall"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"github.com/Chinachani/567bot-sdk/go"
)

func main() {
	botID := flag.String("bot", "100", "synthetic bot ID")
	withImage := flag.Bool("image", false, "emit one image command instead of the menu commands")
	flag.Parse()
	if flag.NArg() != 1 {
		log.Fatal("usage: adapter [-bot ID] [-image] SOCKET")
	}

	var imageRef atomic.Value
	config := bot567.AdapterConfig{
		Platform: "onebot_v11", BotID: *botID,
		Watch: func(ctx context.Context, emit func(*pb.Incoming) error) error {
			if err := emit(&pb.Incoming{Content: &pb.Incoming_Link{Link: pb.LinkState_LINK_ONLINE}}); err != nil {
				return err
			}
			var events []*pb.Incoming
			if *withImage {
				ref := rand.Text()
				imageRef.Store(ref)
				defer imageRef.Store("")
				events = []*pb.Incoming{command("8", "/test", ref)}
			} else {
				events = []*pb.Incoming{
					command("4", "/menu", ""),
					command("5", "/menu export", ""),
					command("5", "/menu export", ""), // Duplicate delivery.
				}
			}
			for _, event := range events {
				if err := emit(event); err != nil {
					return err
				}
			}
			<-ctx.Done()
			return ctx.Err()
		},
		Authorize: func(ctx context.Context, d *pb.Delivery) bool {
			room := d.GetConversation()
			if ctx.Err() != nil || d.GetConnectionId() != "session" || room.GetScene() != pb.Scene_PRIVATE ||
				room.GetId() != "300" || room.GetTopicId() != "" {
				return false
			}
			if *withImage {
				return d.DeliveryId != "" && d.ImageRef != "" && d.ImageRef == imageRef.Load()
			}
			return d.ImageRef == ""
		},
		Send: func(ctx context.Context, d *pb.Delivery) (*pb.Receipt, error) {
			if *withImage && ctx.Err() == nil && d.ImageRef != "" && d.ImageRef == imageRef.Load() {
				return &pb.Receipt{Status: pb.Receipt_ACCEPTED, MessageId: "125"}, nil
			}
			text := d.PlainText
			valid := text == "fixture" || strings.HasPrefix(text, "【长列表示例】") || strings.HasPrefix(text, "【工具菜单】")
			if ctx.Err() != nil || *withImage || !valid {
				return &pb.Receipt{Status: pb.Receipt_REJECTED}, nil
			}
			return &pb.Receipt{Status: pb.Receipt_ACCEPTED, MessageId: "123"}, nil
		},
	}
	if *withImage {
		config.ReadImage = readImage
	} else {
		config.SendMedia = sendMedia
	}
	adapter, err := bot567.NewAdapter(config)
	if err != nil {
		log.Fatal(err)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := adapter.Serve(ctx, flag.Arg(0)); err != nil && ctx.Err() == nil {
		log.Fatal(err)
	}
}

func command(id, text, ref string) *pb.Incoming {
	return &pb.Incoming{
		Conversation: &pb.Conversation{Scene: pb.Scene_PRIVATE, Id: "300"},
		ConnectionId: "session", SenderId: "300", EventId: id, ImageRef: ref,
		Content: &pb.Incoming_Text{Text: text},
	}
}

func readImage(ctx context.Context, _ *pb.ImageRequest) ([]byte, error) {
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewGray(image.Rect(0, 0, 1, 1))); err != nil {
		return nil, err
	}
	return buf.Bytes(), ctx.Err()
}

func sendMedia(ctx context.Context, _ *pb.Delivery, media *bot567.Media) (*pb.Receipt, error) {
	reject := &pb.Receipt{Status: pb.Receipt_REJECTED}
	if ctx.Err() != nil || media.Name != "palette.png" || media.MIME != "image/png" || media.Size > 8_000_000 {
		return reject, nil
	}
	data, err := io.ReadAll(io.LimitReader(media.Source, int64(media.Size)+1))
	if err != nil || len(data) != int(media.Size) {
		return reject, nil
	}
	// Bound the decoded size before accepting the synthetic palette.
	header, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil || header.Width != 192 || header.Height != 128 {
		return reject, nil
	}
	reader := bytes.NewReader(data)
	if _, err := png.Decode(reader); err != nil || reader.Len() != 0 || ctx.Err() != nil {
		return reject, nil
	}
	return &pb.Receipt{Status: pb.Receipt_ACCEPTED, MessageId: "124", Upload: pb.Receipt_UPLOADED}, nil
}
