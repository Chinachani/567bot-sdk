package bot567

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

func imageEvent(n int) *pb.Incoming {
	in := commandEvent()
	in.EventId = fmt.Sprintf("event-%d", n)
	in.ImageRef = fmt.Sprintf("ref-%d", n)
	return in
}

func imageQuery(in *pb.Incoming) *pb.ImageRequest {
	return &pb.ImageRequest{Account: adapterRoute().Account, Conversation: in.Conversation, ConnectionId: in.ConnectionId,
		EventId: in.EventId, SenderId: in.SenderId, ImageRef: in.ImageRef}
}

func TestAdapterImageClaims(t *testing.T) {
	ctx := t.Context()
	w := adapterWatch(ctx, "message.image_reply", "message.image_input.v1", "account.link.v1")
	var a *Adapter
	var reads, sends atomic.Int32
	data := adapterTestImage(t, "png", 2, 2)
	a = testAdapter(t, func(c *AdapterConfig) {
		c.ReadImage = func(_ context.Context, q *pb.ImageRequest) ([]byte, error) {
			reads.Add(1)
			q.Conversation.Id = "changed"
			return data, nil
		}
		c.Send = func(context.Context, *pb.Delivery) (*pb.Receipt, error) {
			sends.Add(1)
			return &pb.Receipt{Status: pb.Receipt_ACCEPTED}, nil
		}
		c.Watch = func(_ context.Context, emit func(*pb.Incoming) error) error {
			in := imageEvent(1)
			if err := emit(in); err != nil {
				return err
			}
			if !w.frames[0].ImageRead || in.ImageRead {
				t.Fatal("missing capability or modified input")
			}
			q := imageQuery(in)
			d := adapterRoute()
			d.ImageRef = q.ImageRef
			bad := proto.CloneOf(q)
			bad.Conversation.TopicId = "other"
			if status.Code(a.ReadImage(bad, &captureStream[pb.ReplyFrame]{ctx: ctx})) != codes.PermissionDenied {
				t.Fatal("foreign topic read")
			}
			other := proto.CloneOf(d)
			other.Conversation.TopicId = "other"
			if r, err := a.Send(ctx, other); err != nil || r.GetStatus() != pb.Receipt_REJECTED {
				t.Fatal("foreign topic echo")
			}
			var wg sync.WaitGroup
			var goodReads, goodEchoes atomic.Int32
			for range 12 {
				wg.Go(func() {
					s := &captureStream[pb.ReplyFrame]{ctx: ctx}
					if err := a.ReadImage(q, s); err == nil {
						goodReads.Add(1)
						if len(s.frames) != 3 || s.frames[0].GetMedia().GetName() != "input.png" {
							t.Error("missing image stream")
						}
					} else if status.Code(err) != codes.PermissionDenied && status.Code(err) != codes.ResourceExhausted {
						t.Error(err)
					}
				})
				wg.Go(func() {
					r, err := a.Send(ctx, d)
					if err != nil {
						t.Error(err)
					} else if r.GetStatus() == pb.Receipt_ACCEPTED {
						goodEchoes.Add(1)
					}
				})
			}
			wg.Wait()
			if goodReads.Load() != 1 || goodEchoes.Load() != 1 || reads.Load() != 1 || sends.Load() != 1 {
				t.Fatal("read and echo must each succeed exactly once")
			}
			dup := imageEvent(2)
			dup.EventId = in.EventId
			reused := imageEvent(3)
			reused.ImageRef = in.ImageRef
			for _, repeated := range []*pb.Incoming{in, dup, reused} {
				if err := emit(repeated); err != nil {
					return err
				}
			}
			if len(w.frames) != 1 {
				t.Fatal("reference reissued")
			}
			return nil
		}
	})
	if err := a.Watch(a.account, w); err != nil {
		t.Fatal(err)
	}
}

func TestAdapterImageRevocation(t *testing.T) {
	for _, mode := range []string{"echo only", "read only", "expired", "reconnected", "denied", "revoked", "failure", "invalid"} {
		t.Run(mode, func(t *testing.T) {
			ctx := t.Context()
			features := []string{"message.image_reply", "message.image_input.v1"}
			switch mode {
			case "echo only":
				features = features[:1]
			case "read only":
				features = features[1:]
			}
			w := adapterWatch(ctx, features...)
			var a *Adapter
			var calls, checks int
			a = testAdapter(t, func(c *AdapterConfig) {
				c.Authorize = func(_ context.Context, d *pb.Delivery) bool {
					checks++
					if d.DeliveryId != "event-1" || d.ImageRef != "ref-1" {
						t.Fatal("wrong authorization subject")
					}
					return mode != "denied" && (mode != "revoked" || checks == 1)
				}
				c.ReadImage = func(context.Context, *pb.ImageRequest) ([]byte, error) {
					calls++
					if mode == "failure" {
						return nil, errors.New("sensitive detail")
					}
					if mode == "invalid" {
						return []byte("GIF89a"), nil
					}
					return adapterTestImage(t, "jpg", 2, 2), nil
				}
				c.Watch = func(_ context.Context, emit func(*pb.Incoming) error) error {
					in := imageEvent(1)
					if err := emit(in); err != nil {
						return err
					}
					switch mode {
					case "expired":
						a.images[in.ImageRef].expires = time.Now().Add(-time.Second)
					case "reconnected":
						if err := emit(&pb.Incoming{Content: &pb.Incoming_Link{Link: pb.LinkState_LINK_OFFLINE}}); err != nil {
							return err
						}
						if err := emit(commandEvent()); err != nil {
							return err
						}
					case "read only":
						if len(w.frames) != 0 {
							t.Fatal("unsupported caption forwarded")
						}
					case "echo only":
						if len(w.frames) != 1 || w.frames[0].ImageRead {
							t.Fatal("unnegotiated read")
						}
					}
					for attempt := range 2 {
						s := &captureStream[pb.ReplyFrame]{ctx: ctx}
						err := a.ReadImage(imageQuery(in), s)
						want := codes.PermissionDenied
						if attempt == 0 && (mode == "failure" || mode == "invalid") {
							want = codes.Unavailable
						}
						if status.Code(err) != want || len(s.frames) != 0 || strings.Contains(err.Error(), "sensitive") {
							t.Fatal("read exposed data or retried", err)
						}
					}
					return nil
				}
			})
			if err := a.Watch(a.account, w); err != nil {
				t.Fatal(err)
			}
			want := 0
			if mode == "revoked" || mode == "failure" || mode == "invalid" {
				want = 1
			}
			if calls != want || (mode == "denied" && checks != 1) {
				t.Fatalf("calls %d checks %d", calls, checks)
			}
		})
	}
}

func TestAdapterImageBudget(t *testing.T) {
	w := adapterWatch(t.Context(), "message.image_reply", "message.image_input.v1")
	var a *Adapter
	a = testAdapter(t, func(c *AdapterConfig) {
		c.ReadImage = func(context.Context, *pb.ImageRequest) ([]byte, error) { return nil, nil }
		c.Watch = func(_ context.Context, emit func(*pb.Incoming) error) error {
			for i := range 257 {
				if err := emit(imageEvent(i)); err != nil {
					return err
				}
			}
			if len(w.frames) != 256 || len(a.images) != 256 {
				t.Fatal("grant limit")
			}
			a.images["ref-0"].expires = time.Now().Add(-time.Second)
			return emit(imageEvent(257))
		}
	})
	if err := a.Watch(a.account, w); err != nil || len(w.frames) != 257 || len(a.images) != 256 || a.images["ref-0"] != nil {
		t.Fatal("grant cleanup", err)
	}
}
