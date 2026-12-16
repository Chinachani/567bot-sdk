package bot567

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

type captureStream[T any] struct {
	grpc.ServerStream
	ctx    context.Context
	frames []*T
}

func (s *captureStream[T]) Context() context.Context { return s.ctx }
func (s *captureStream[T]) Send(f *T) error {
	s.frames = append(s.frames, f)
	return nil
}

func adapterWatch(ctx context.Context, features ...string) *captureStream[pb.Incoming] {
	return &captureStream[pb.Incoming]{ctx: metadata.NewIncomingContext(ctx, metadata.MD{"bot567-watch": features})}
}

func commandEvent() *pb.Incoming {
	return &pb.Incoming{
		Conversation: &pb.Conversation{Scene: pb.Scene_GROUP, Id: "room", TopicId: "topic"},
		ConnectionId: "session", SenderId: "user", EventId: "event", Content: &pb.Incoming_Text{Text: "/test"},
	}
}

func adapterRoute() *pb.Delivery {
	return &pb.Delivery{
		Account: &pb.Account{Platform: "test", BotId: "bot"}, Conversation: commandEvent().Conversation,
		DeliveryId: "delivery", ConnectionId: "session",
	}
}

func testAdapter(t *testing.T, configure func(*AdapterConfig)) *Adapter {
	t.Helper()
	c := AdapterConfig{
		Platform: "test", BotID: "bot",
		Watch: func(ctx context.Context, emit func(*pb.Incoming) error) error { return emit(commandEvent()) },
		Authorize: func(ctx context.Context, d *pb.Delivery) bool {
			return proto.Equal(d.Conversation, commandEvent().Conversation)
		},
		Send: func(ctx context.Context, d *pb.Delivery) (*pb.Receipt, error) {
			return &pb.Receipt{Status: pb.Receipt_ACCEPTED}, nil
		},
	}
	configure(&c)
	a, err := NewAdapter(c)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func TestAdapterAccountAndEvents(t *testing.T) {
	valid := testAdapter(t, func(*AdapterConfig) {}).config
	for _, mutate := range []func(*AdapterConfig){
		func(c *AdapterConfig) { c.Platform = "a\u200bb" },
		func(c *AdapterConfig) { c.BotID = strings.Repeat("中", 65) },
		func(c *AdapterConfig) { c.Watch = nil },
		func(c *AdapterConfig) { c.Authorize = nil },
		func(c *AdapterConfig) { c.Send = nil },
	} {
		c := valid
		mutate(&c)
		if _, err := NewAdapter(c); err == nil {
			t.Error("accepted invalid configuration")
		}
	}
	ctx := t.Context()
	w := adapterWatch(ctx, "account.link.v1")
	for name, change := range map[string]func(*pb.Incoming){
		"nil room":  func(i *pb.Incoming) { i.Conversation = nil },
		"private":   func(i *pb.Incoming) { i.Conversation.Scene = pb.Scene_PRIVATE },
		"scene":     func(i *pb.Incoming) { i.Conversation.Scene = 99 },
		"topic":     func(i *pb.Incoming) { i.Conversation.TopicId = "a b" },
		"event":     func(i *pb.Incoming) { i.EventId = "a\n" },
		"sender":    func(i *pb.Incoming) { i.SenderId = "" },
		"reply":     func(i *pb.Incoming) { i.ReplyTo = "\u200d" },
		"session":   func(i *pb.Incoming) { i.ConnectionId = "" },
		"context":   func(i *pb.Incoming) { i.MessageContext = &pb.MessageContext{} },
		"reference": func(i *pb.Incoming) { i.SourceReference = "private" },
		"oversize":  func(i *pb.Incoming) { i.Content = &pb.Incoming_Text{Text: strings.Repeat("😀", 4096)} },
		"blank":     func(i *pb.Incoming) { i.Content = &pb.Incoming_Text{Text: " "} },
		"missing":   func(i *pb.Incoming) { i.Content = nil },
		"callback":  func(i *pb.Incoming) { i.Content = &pb.Incoming_CallbackToken{CallbackToken: "a b"} },
		"mixed":     func(i *pb.Incoming) { i.Content = &pb.Incoming_Link{Link: pb.LinkState_LINK_OFFLINE} },
		"unknown":   func(i *pb.Incoming) { i.ProtoReflect().SetUnknown([]byte{0x78, 1}) },
	} {
		t.Run(name, func(t *testing.T) {
			a := testAdapter(t, func(c *AdapterConfig) {
				c.Watch = func(_ context.Context, emit func(*pb.Incoming) error) error {
					in := commandEvent()
					change(in)
					return emit(in)
				}
			})
			if err := a.Watch(adapterRoute().Account, w); status.Code(err) != codes.Internal || len(w.frames) != 0 {
				t.Fatal("invalid event forwarded", err)
			}
		})
	}
}

func TestAdapterWatchAndSend(t *testing.T) {
	ctx := t.Context()
	w := adapterWatch(ctx)
	d := adapterRoute()
	d.PlainText = "hello"
	var a *Adapter
	var sent int
	check := func(d *pb.Delivery, want pb.Receipt_Status) {
		t.Helper()
		r, err := a.Send(ctx, d)
		if err != nil || r.GetStatus() != want {
			t.Fatalf("delivery status %v, %v", r, err)
		}
	}
	a = testAdapter(t, func(c *AdapterConfig) {
		c.Watch = func(_ context.Context, emit func(*pb.Incoming) error) error {
			if status.Code(a.Watch(d.Account, w)) != codes.AlreadyExists {
				t.Fatal("duplicate subscription")
			}
			in := commandEvent()
			in.ImageRef, in.ImageRead, in.MediaStream = "pic", true, true
			if err := emit(in); err != nil {
				return err
			}
			in.ImageRef = ""
			if err := emit(in); err != nil {
				return err
			}
			if !in.ImageRead || !in.MediaStream || len(w.frames) != 1 || w.frames[0].ImageRead || w.frames[0].MediaStream {
				t.Fatal("incorrect capability negotiation")
			}
			check(d, pb.Receipt_ACCEPTED)
			for _, mutate := range []func(*pb.Delivery){
				func(d *pb.Delivery) { d.Account.BotId = "other" },
				func(d *pb.Delivery) { d.Account.Platform = "other" },
				func(d *pb.Delivery) { d.Conversation.TopicId = "different" },
				func(d *pb.Delivery) { d.ConnectionId = "stale" },
				func(d *pb.Delivery) { d.DeliveryId = "" },
				func(d *pb.Delivery) { d.PlainText = strings.Repeat("汉", 4097) },
				func(d *pb.Delivery) { d.ImageRef = "pic" },
				func(d *pb.Delivery) { d.PlainText, d.ImageRef = "", "pic" },
			} {
				bad := proto.CloneOf(d)
				mutate(bad)
				check(bad, pb.Receipt_REJECTED)
			}
			if err := emit(&pb.Incoming{Content: &pb.Incoming_Link{Link: pb.LinkState_LINK_OFFLINE}}); err != nil {
				return err
			}
			check(d, pb.Receipt_REJECTED)
			return nil
		}
		c.Send = func(context.Context, *pb.Delivery) (*pb.Receipt, error) {
			sent++
			return &pb.Receipt{Status: pb.Receipt_ACCEPTED}, nil
		}
	})
	check(d, pb.Receipt_REJECTED)
	if status.Code(a.Watch(&pb.Account{Platform: "test", BotId: "other"}, w)) != codes.PermissionDenied {
		t.Fatal("foreign account")
	}
	if err := a.Watch(d.Account, w); err != nil || sent != 1 || len(w.frames) != 1 {
		t.Fatalf("watch %v, sent %d, forwarded %d", err, sent, len(w.frames))
	}
	check(d, pb.Receipt_REJECTED)
}

func TestAdapterCancellationAndRedaction(t *testing.T) {
	for _, mode := range []string{"cancel", "reconnect", "disconnect during send", "transport error", "missing receipt"} {
		t.Run(mode, func(t *testing.T) {
			var a *Adapter
			var emit func(*pb.Incoming) error
			var sent int
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			d := adapterRoute()
			d.PlainText = "hello"
			offline := func() {
				if err := emit(&pb.Incoming{Content: &pb.Incoming_Link{Link: pb.LinkState_LINK_OFFLINE}}); err != nil {
					t.Fatal(err)
				}
			}
			a = testAdapter(t, func(c *AdapterConfig) {
				c.Authorize = func(_ context.Context, route *pb.Delivery) bool {
					route.Conversation.Id = "tampered"
					switch mode {
					case "cancel":
						cancel()
					case "reconnect":
						offline()
						if err := emit(commandEvent()); err != nil {
							t.Fatal(err)
						}
					}
					return true
				}
				c.Send = func(call context.Context, route *pb.Delivery) (*pb.Receipt, error) {
					sent++
					if route.Conversation.Id != "room" {
						t.Fatal("policy changed target")
					}
					switch mode {
					case "disconnect during send":
						offline()
						select {
						case <-call.Done():
							if ctx.Err() != nil {
								t.Fatal("connection did not cancel transport")
							}
						case <-ctx.Done():
							t.Fatal("stale send")
						}
						return &pb.Receipt{Status: pb.Receipt_UNKNOWN}, nil
					case "missing receipt":
						return nil, nil
					}
					return nil, errors.New("sensitive detail")
				}
				c.Watch = func(_ context.Context, out func(*pb.Incoming) error) error {
					emit = out
					if err := emit(commandEvent()); err != nil {
						return err
					}
					r, err := a.Send(ctx, d)
					switch mode {
					case "cancel", "reconnect":
						if err != nil || r.GetStatus() != pb.Receipt_REJECTED || sent != 0 {
							t.Fatal("stale callback")
						}
					case "disconnect during send":
						if err != nil || r == nil || r.Status != pb.Receipt_UNKNOWN || sent != 1 {
							t.Fatal("unknown receipt changed")
						}
					default:
						if status.Code(err) != codes.Internal || strings.Contains(err.Error(), "sensitive") || sent != 1 {
							t.Fatal("callback error exposed or retried")
						}
					}
					return errors.New("sensitive detail")
				}
			})
			if err := a.Watch(d.Account, adapterWatch(t.Context())); status.Code(err) != codes.Internal || strings.Contains(err.Error(), "sensitive") {
				t.Fatal("watch error exposed")
			}
		})
	}
}
