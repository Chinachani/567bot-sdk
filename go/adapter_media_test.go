package bot567

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"testing"
	"time"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"github.com/Chinachani/567bot-protocol/stream"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/local"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type adapterUpload struct {
	grpc.ServerStream
	ctx     context.Context
	frames  []*pb.ReplyFrame
	before  func(int)
	reads   int
	receipt *pb.Receipt
}

func (s *adapterUpload) Context() context.Context { return s.ctx }
func (s *adapterUpload) SendAndClose(r *pb.Receipt) error {
	s.receipt = r
	return nil
}
func (s *adapterUpload) Recv() (*pb.ReplyFrame, error) {
	if s.before != nil {
		s.before(s.reads)
	}
	s.reads++
	if len(s.frames) == 0 {
		return nil, io.EOF
	}
	f := s.frames[0]
	s.frames = s.frames[1:]
	return f, nil
}

func newUpload(t *testing.T, data []byte) *adapterUpload {
	t.Helper()
	s := &adapterUpload{ctx: t.Context()}
	s.frames = append(s.frames, &pb.ReplyFrame{Content: &pb.ReplyFrame_Route{Route: adapterRoute()}})
	header := &pb.MediaHeader{Name: "示例.mp4", Mime: "video/mp4", Size: uint32(len(data))}
	if err := stream.Send(s.ctx, header, bytes.NewReader(data), func(f *pb.ReplyFrame) error {
		s.frames = append(s.frames, f)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestAdapterMediaBoundaries(t *testing.T) {
	ctx := t.Context()
	var a *Adapter
	var calls int
	var src io.Reader
	var data []byte
	reject := func(t *testing.T, s *adapterUpload) {
		t.Helper()
		before := calls
		if err := a.SendMedia(s); err != nil || s.receipt.GetStatus() != pb.Receipt_REJECTED || calls != before {
			t.Fatal("invalid media reached transport", err, s.receipt)
		}
	}
	a = testAdapter(t, func(c *AdapterConfig) {
		c.SendMedia = func(_ context.Context, d *pb.Delivery, m *Media) (*pb.Receipt, error) {
			calls++
			src = m.Source
			if m.Size != uint32(len(data)) || m.MIME != "video/mp4" || m.Name != "示例.mp4" || d.DeliveryId != "delivery" {
				t.Fatal("wrong header or route")
			}
			if n, err := io.Copy(io.Discard, src); err != nil || n != int64(len(data)) {
				t.Fatal("incomplete media")
			}
			return &pb.Receipt{Status: pb.Receipt_UNKNOWN, Upload: pb.Receipt_UPLOADED}, nil
		}
		c.Watch = func(_ context.Context, emit func(*pb.Incoming) error) error {
			if err := emit(commandEvent()); err != nil {
				return err
			}
			for name, change := range map[string]func(*adapterUpload){
				"nil":       func(s *adapterUpload) { s.frames = nil },
				"route":     func(s *adapterUpload) { s.frames[0].GetRoute().ImageRef = "mixed" },
				"topic":     func(s *adapterUpload) { s.frames[0].GetRoute().Conversation.TopicId = "other" },
				"header":    func(s *adapterUpload) { s.frames[1].GetMedia().Size = 8_000_001 },
				"extension": func(s *adapterUpload) { s.frames[1].GetMedia().Name = "file.png" },
				"file": func(s *adapterUpload) {
					s.frames[1].GetMedia().Name = "file.txt"
					s.frames[1].GetMedia().Mime = "text/plain"
				},
				"mixed":   func(s *adapterUpload) { s.frames[2].ProtoReflect().SetUnknown([]byte{0x78, 1}) },
				"partial": func(s *adapterUpload) { s.frames[2].Content = &pb.ReplyFrame_Chunk{Chunk: []byte{1}} },
				"digest":  func(s *adapterUpload) { s.frames[len(s.frames)-1].GetSha256()[0] ^= 1 },
				"missing": func(s *adapterUpload) { s.frames = s.frames[:len(s.frames)-1] },
				"extra":   func(s *adapterUpload) { s.frames = append(s.frames, s.frames[0]) },
			} {
				t.Run(name, func(t *testing.T) {
					s := newUpload(t, make([]byte, stream.ChunkSize+1))
					change(s)
					reject(t, s)
				})
			}
			for _, size := range []int{stream.ChunkSize, stream.ChunkSize + 1, 8_000_000} {
				data = make([]byte, size)
				s := newUpload(t, data)
				s.before = func(n int) {
					if n == len(data)/stream.ChunkSize+2 {
						second := newUpload(t, []byte{1})
						reject(t, second)
						if second.reads != 0 {
							t.Fatal("read concurrent upload")
						}
					}
				}
				if err := a.SendMedia(s); err != nil || s.receipt.GetStatus() != pb.Receipt_UNKNOWN ||
					s.receipt.GetUpload() != pb.Receipt_UPLOADED {
					t.Fatal("upload changed delivery outcome", err)
				}
				if n, err := src.Read(make([]byte, 1)); n != 0 || err != io.EOF {
					t.Fatal("retained media")
				}
			}
			return nil
		}
	})
	if err := a.Watch(a.account, adapterWatch(ctx, "message.media_stream")); err != nil || calls != 3 {
		t.Fatal("media watch", err, calls)
	}
	reject(t, newUpload(t, []byte{1}))
	if code := status.Code(testAdapter(t, func(*AdapterConfig) {}).SendMedia(newUpload(t, []byte{1}))); code != codes.Unimplemented {
		t.Fatal(code)
	}
}

func TestAdapterStalledUpload(t *testing.T) {
	ctx, stop := context.WithTimeout(t.Context(), 2*time.Second)
	defer stop()
	started := make(chan struct{})
	done := make(chan error, 1)
	var a *Adapter
	a = testAdapter(t, func(c *AdapterConfig) {
		c.SendMedia = func(context.Context, *pb.Delivery, *Media) (*pb.Receipt, error) {
			return &pb.Receipt{Status: pb.Receipt_ACCEPTED}, nil
		}
		c.Watch = func(_ context.Context, emit func(*pb.Incoming) error) error {
			if err := emit(commandEvent()); err != nil {
				return err
			}
			// Simulate a client that never finishes its first frame. gRPC
			// cancels the pending Recv when the RPC handler returns.
			rpc, cancel := context.WithCancel(ctx)
			defer cancel()
			s := &adapterUpload{ctx: rpc, before: func(int) {
				close(started)
				<-rpc.Done()
			}}
			go func() {
				err := a.SendMedia(s)
				cancel()
				done <- err
			}()
			select {
			case <-started:
			case <-ctx.Done():
				t.Fatal("upload did not start")
			}
			if err := emit(&pb.Incoming{Content: &pb.Incoming_Link{Link: pb.LinkState_LINK_OFFLINE}}); err != nil {
				return err
			}
			if err := emit(commandEvent()); err != nil {
				return err
			}
			select {
			case err := <-done:
				if ctx.Err() != nil || err != nil || s.receipt.GetStatus() != pb.Receipt_REJECTED {
					t.Fatal("stale upload did not terminate on disconnect", err)
				}
			case <-ctx.Done():
				t.Fatal("stalled upload retained account slot across reconnect")
			}
			next := newUpload(t, []byte{1})
			if err := a.SendMedia(next); err != nil || next.receipt.GetStatus() != pb.Receipt_ACCEPTED {
				t.Fatal("replacement upload failed", err)
			}
			return nil
		}
	})
	if err := a.Watch(a.account, adapterWatch(ctx, "message.media_stream")); err != nil {
		t.Fatal(err)
	}
}

func TestAdapterUploadWatchCancellation(t *testing.T) {
	ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
	defer stop()
	dir := t.TempDir()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "a.sock")
	authorized := make(chan struct{}, 1)
	a := testAdapter(t, func(c *AdapterConfig) {
		c.Watch = func(ctx context.Context, emit func(*pb.Incoming) error) error {
			if err := emit(commandEvent()); err != nil {
				return err
			}
			<-ctx.Done()
			return ctx.Err()
		}
		c.Authorize = func(context.Context, *pb.Delivery) bool {
			authorized <- struct{}{}
			return true
		}
		c.SendMedia = func(context.Context, *pb.Delivery, *Media) (*pb.Receipt, error) {
			t.Error("truncated upload sent")
			return nil, io.ErrUnexpectedEOF
		}
	})
	done := make(chan error, 1)
	go func() { done <- a.Serve(ctx, path) }()
	defer func() {
		stop()
		if err := <-done; err != nil {
			t.Error(err)
		}
	}()
	cc, err := grpc.NewClient("unix://"+path, grpc.WithTransportCredentials(local.NewCredentials()))
	if err != nil {
		t.Fatal(err)
	}
	defer cc.Close()
	client := pb.NewAdapterClient(cc)
	sub, unsubscribe := context.WithCancel(metadata.AppendToOutgoingContext(ctx, "bot567-watch", "message.media_stream"))
	defer unsubscribe()
	watch, err := client.Watch(sub, a.account, grpc.WaitForReady(true))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := watch.Recv(); err != nil {
		t.Fatal(err)
	}
	upload, err := client.SendMedia(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := upload.Send(&pb.ReplyFrame{Content: &pb.ReplyFrame_Route{Route: adapterRoute()}}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-authorized:
	case <-ctx.Done():
		t.Fatal("missing route")
	}
	unsubscribe()
	// Do not half-close the upload. Cancelling Watch alone must terminate it.
	var r pb.Receipt
	if err := upload.RecvMsg(&r); err != nil || r.Status != pb.Receipt_REJECTED {
		t.Fatal("upload outlived subscription", err)
	}
}

func TestAdapterUploadDisconnect(t *testing.T) {
	for _, when := range []string{"route", "header", "chunk", "digest", "eof", "authorize", "revoke"} {
		t.Run(when, func(t *testing.T) {
			var a *Adapter
			var emit func(*pb.Incoming) error
			reconnect := func() {
				if err := emit(&pb.Incoming{Content: &pb.Incoming_Link{Link: pb.LinkState_LINK_OFFLINE}}); err != nil {
					t.Fatal(err)
				}
				if err := emit(commandEvent()); err != nil {
					t.Fatal(err)
				}
			}
			var checks int
			a = testAdapter(t, func(c *AdapterConfig) {
				c.Authorize = func(context.Context, *pb.Delivery) bool {
					checks++
					if when == "authorize" && checks == 2 {
						reconnect()
					}
					return when != "revoke" || checks == 1
				}
				c.SendMedia = func(context.Context, *pb.Delivery, *Media) (*pb.Receipt, error) {
					t.Fatal("sent through replacement connection")
					return nil, nil
				}
				c.Watch = func(_ context.Context, out func(*pb.Incoming) error) error {
					emit = out
					if err := emit(commandEvent()); err != nil {
						return err
					}
					s := newUpload(t, []byte{1})
					replaced := make(chan struct{})
					s.before = func(n int) {
						if []string{"route", "header", "chunk", "digest", "eof"}[n] == when {
							reconnect()
							close(replaced)
						}
					}
					if err := a.SendMedia(s); err != nil || s.receipt.GetStatus() != pb.Receipt_REJECTED {
						t.Fatal("stale upload", err)
					}
					if when != "authorize" && when != "revoke" {
						select {
						case <-replaced:
						case <-time.After(time.Second):
							t.Fatal("connection was not replaced")
						}
					}
					return nil
				}
			})
			if err := a.Watch(a.account, adapterWatch(t.Context(), "message.media_stream")); err != nil {
				t.Fatal(err)
			}
		})
	}
}
