package bot567

import (
	"bytes"
	"context"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"github.com/Chinachani/567bot-protocol/stream"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// The only owner is the current upload. Do not leave a readable copy in a
// retained Media after the transport callback returns.
type adapterSource struct{ data bytes.Buffer }

func (s *adapterSource) Read(p []byte) (int, error) { return s.data.Read(p) }
func (s *adapterSource) Close() error {
	s.data = bytes.Buffer{}
	return nil
}

// Recv observes only the RPC lifetime. A disconnected platform may leave
// the host waiting indefinitely. Let the handler return and release the
// upload slot on disconnect, which also unblocks gRPC's outstanding Recv.
// Only request a frame when the preceding one has passed validation.
func adapterReceiver(ctx context.Context, recv stream.ReceiveFrame) stream.ReceiveFrame {
	type result struct {
		frame *pb.ReplyFrame
		err   error
	}
	next := make(chan struct{})
	ready := make(chan result)
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-next:
			}
			f, err := recv()
			select {
			case <-ctx.Done():
				return
			case ready <- result{f, err}:
			}
			if err != nil {
				return
			}
		}
	}()
	return func() (*pb.ReplyFrame, error) {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case next <- struct{}{}:
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case r := <-ready:
			return r.frame, r.err
		}
	}
}

func (a *Adapter) SendMedia(s grpc.ClientStreamingServer[pb.ReplyFrame, pb.Receipt]) error {
	if a.config.SendMedia == nil {
		return status.Error(codes.Unimplemented, "media unavailable")
	}
	reject := func() error { return s.SendAndClose(rejectedDelivery()) }
	// Bind before the first potentially blocking Recv, including the route.
	c := a.current()
	if !c.active(s.Context()) || !c.media || !a.upload.TryLock() {
		return reject()
	}
	defer a.upload.Unlock()
	ctx, cancel := c.bind(s.Context())
	defer cancel()
	next := adapterReceiver(ctx, s.Recv)
	recv := func() (*pb.ReplyFrame, error) {
		if !c.active(ctx) {
			return nil, context.Canceled
		}
		f, err := next()
		if !c.active(ctx) {
			return nil, context.Canceled
		}
		if f != nil && (err != nil || len(f.ProtoReflect().GetUnknown()) != 0) {
			return nil, stream.ErrMedia
		}
		return f, err
	}
	first, err := recv()
	d := first.GetRoute()
	if err != nil || !a.validRoute(c, d) || d.ImageRef != "" || d.PlainText != "" || !a.allowed(ctx, c, d) {
		return reject()
	}
	frame, err := recv()
	h := frame.GetMedia()
	if err != nil || !stream.ValidHeader(h) || h.Size > 8_000_000 ||
		(h.Mime != "image/png" && h.Mime != "image/jpeg" && h.Mime != "video/mp4") {
		return reject()
	}
	var src adapterSource
	defer src.Close()
	src.data.Grow(int(h.Size))
	if stream.Receive(ctx, h.Size, &src.data, recv) != nil || !a.allowed(ctx, c, d) {
		return reject()
	}
	media := &Media{Name: h.Name, MIME: h.Mime, Size: h.Size, Source: &src}
	receipt, err := adapterReceipt(a.config.SendMedia(ctx, d, media))
	if err != nil {
		return err
	}
	return s.SendAndClose(receipt)
}
