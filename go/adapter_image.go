package bot567

import (
	"bytes"
	"context"
	"time"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"github.com/Chinachani/567bot-protocol/stream"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

type adapterImage struct {
	request    *pb.ImageRequest
	generation uint64
	expires    time.Time
	read, echo bool
}

// Caller holds mu. Keep spent grants until expiration. A repeated event or
// reused reference cannot mint another read, even across a reconnect.
func (a *Adapter) issueImage(in *pb.Incoming) bool {
	now := time.Now()
	for key, ref := range a.images {
		if !now.Before(ref.expires) {
			delete(a.images, key)
		} else if key == in.ImageRef || (ref.request.EventId == in.EventId &&
			proto.Equal(ref.request.Conversation, in.Conversation)) {
			return false
		}
	}
	if len(a.images) >= 256 {
		return false
	}
	a.images[in.ImageRef] = &adapterImage{
		request: &pb.ImageRequest{
			Account: a.account, Conversation: proto.CloneOf(in.Conversation), ConnectionId: in.ConnectionId,
			EventId: in.EventId, SenderId: in.SenderId, ImageRef: in.ImageRef,
		},
		generation: a.generation, expires: now.Add(15 * time.Second), read: in.ImageRead, echo: true,
	}
	return true
}

// An exact match consumes one right before any external callback. Read and
// echo are separate operations. Neither can be replayed after a failed call.
func (a *Adapter) claimImage(c *adapterConnection, d *pb.Delivery, query *pb.ImageRequest) *adapterImage {
	a.mu.Lock()
	defer a.mu.Unlock()
	ref := a.images[d.ImageRef]
	if ref == nil || c != a.connection || ref.generation != c.generation || !time.Now().Before(ref.expires) ||
		!proto.Equal(ref.request.Conversation, d.Conversation) {
		return nil
	}
	if query != nil {
		if !ref.read || !proto.Equal(ref.request, query) {
			return nil
		}
		ref.read = false
	} else {
		if !ref.echo {
			return nil
		}
		ref.echo = false
	}
	return ref
}

func (a *Adapter) ReadImage(q *pb.ImageRequest, s grpc.ServerStreamingServer[pb.ReplyFrame]) error {
	if a.config.ReadImage == nil {
		return status.Error(codes.Unimplemented, "image reading unavailable")
	}
	denied := status.Error(codes.PermissionDenied, "image reference unavailable")
	failed := status.Error(codes.Unavailable, "image unavailable")
	c := a.current()
	if !c.active(s.Context()) || q == nil {
		return denied
	}
	if !a.download.TryLock() {
		return status.Error(codes.ResourceExhausted, "image reader busy")
	}
	defer a.download.Unlock()
	d := &pb.Delivery{Account: q.Account, Conversation: q.Conversation, ConnectionId: q.ConnectionId,
		DeliveryId: q.EventId, ImageRef: q.ImageRef}
	ref := a.claimImage(c, d, q)
	if ref == nil {
		return denied
	}
	ctx, cancel := c.bind(s.Context())
	defer cancel()
	ctx, stop := context.WithDeadline(ctx, ref.expires)
	defer stop()
	active := func() bool { return c.active(ctx) && time.Now().Before(ref.expires) }
	if !a.allowed(ctx, c, d) || !active() {
		return denied
	}
	data, err := a.config.ReadImage(ctx, proto.CloneOf(ref.request))
	if err != nil || !active() {
		return failed
	}
	header := adapterImageHeader(data)
	if header == nil {
		return failed
	}
	if !a.allowed(ctx, c, d) {
		return denied
	}
	err = stream.Send(ctx, header, bytes.NewReader(data), func(f *pb.ReplyFrame) error {
		if !active() {
			return denied
		}
		return s.Send(f)
	})
	if err != nil || !active() {
		return failed
	}
	return nil
}
