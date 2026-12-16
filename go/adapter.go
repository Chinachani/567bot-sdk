package bot567

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

// AdapterConfig binds a trusted transport to one authenticated account.
// Watch calls emit serially, stops on its first error and must not retain it.
// Assign a fresh connection ID after login and emit LINK_OFFLINE on disconnect.
// All other callbacks may run concurrently and must honor context cancellation.
type AdapterConfig struct {
	Platform, BotID string
	Watch           func(ctx context.Context, emit func(*pb.Incoming) error) error
	// Authorize checks the live transport, destination, topic and any image
	// reference. It may run repeatedly and must not consume the reference.
	Authorize func(context.Context, *pb.Delivery) bool
	// Send uses only the authorized connection, never a replacement.
	Send func(context.Context, *pb.Delivery) (*pb.Receipt, error)
	// Optional. The media source is only valid during this call.
	SendMedia func(context.Context, *pb.Delivery, *Media) (*pb.Receipt, error)
	// Optional. Fetch one static PNG or JPEG (at most 4 MiB) from the
	// original event. Never interpret the reference as a path or URL.
	ReadImage func(context.Context, *pb.ImageRequest) ([]byte, error)
}

// Adapter implements the V2 adapter service. Construct it with NewAdapter.
type Adapter struct {
	pb.UnimplementedAdapterServer
	config  AdapterConfig
	account *pb.Account

	mu         sync.Mutex
	watching   bool
	connection *adapterConnection
	generation uint64
	images     map[string]*adapterImage
	upload     sync.Mutex
	download   sync.Mutex
}

// A new lifetime is allocated even if the transport reuses an ID after a
// disconnect. Old calls can never inherit the new subscription's features.
type adapterConnection struct {
	ctx        context.Context
	cancel     context.CancelFunc
	id         string
	generation uint64
	media      bool
}

func NewAdapter(c AdapterConfig) (*Adapter, error) {
	if !adapterID(c.Platform) || !adapterID(c.BotID) || c.Watch == nil || c.Authorize == nil || c.Send == nil {
		return nil, errors.New("invalid adapter account or missing callback")
	}
	return &Adapter{
		config: c, account: &pb.Account{Platform: c.Platform, BotId: c.BotID},
		images: make(map[string]*adapterImage),
	}, nil
}

func (a *Adapter) Serve(ctx context.Context, path string) error {
	if a == nil || a.account == nil {
		return errors.New("missing adapter configuration")
	}
	return ServeAdapter(ctx, path, a)
}

func adapterID(s string) bool {
	if len(s) == 0 || len(s) > 192 || !utf8.ValidString(s) {
		return false
	}
	for _, r := range s {
		if unicode.IsSpace(r) || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return false
		}
	}
	return true
}

func adapterRoom(c *pb.Conversation) bool {
	return adapterID(c.GetId()) && len(c.ProtoReflect().GetUnknown()) == 0 &&
		(c.Scene == pb.Scene_PRIVATE || c.Scene == pb.Scene_GROUP) && (c.TopicId == "" || adapterID(c.TopicId))
}

func adapterText(text string) bool {
	return utf8.ValidString(text) && strings.TrimSpace(text) != "" && utf8.RuneCountInString(text) <= 4096
}

func adapterEvent(in *pb.Incoming) bool {
	c := in.GetConversation()
	if !adapterRoom(c) || !adapterID(in.SenderId) || !adapterID(in.EventId) || !adapterID(in.ConnectionId) ||
		(c.Scene == pb.Scene_PRIVATE && c.Id != in.SenderId) || (in.ReplyTo != "" && !adapterID(in.ReplyTo)) ||
		in.MessageContext != nil || in.SourceReference != "" || len(in.ProtoReflect().GetUnknown()) != 0 {
		return false
	}
	switch v := in.Content.(type) {
	case *pb.Incoming_Text:
		return v != nil && adapterText(v.Text) && (in.ImageRef == "" || adapterID(in.ImageRef))
	case *pb.Incoming_CallbackToken:
		return v != nil && adapterID(v.CallbackToken) && in.ImageRef == ""
	}
	return false
}

// Caller holds mu. No transport callbacks run under this lock.
func (a *Adapter) disconnect() {
	if a.connection != nil {
		a.connection.cancel()
		a.connection = nil
	}
}

func (a *Adapter) Watch(account *pb.Account, s grpc.ServerStreamingServer[pb.Incoming]) error {
	if a.account == nil || !proto.Equal(account, a.account) {
		return status.Error(codes.PermissionDenied, "account mismatch")
	}
	a.mu.Lock()
	if a.watching {
		a.mu.Unlock()
		return status.Error(codes.AlreadyExists, "already subscribed")
	}
	a.watching = true
	a.mu.Unlock()
	defer func() {
		a.mu.Lock()
		a.disconnect()
		a.watching = false
		a.mu.Unlock()
	}()
	ctx, cancel := context.WithCancel(s.Context())
	defer cancel()
	features := metadata.ValueFromIncomingContext(ctx, "bot567-watch")
	link := slices.Contains(features, "account.link.v1")
	media := a.config.SendMedia != nil && slices.Contains(features, "message.media_stream")
	images := slices.Contains(features, "message.image_reply")
	read := images && a.config.ReadImage != nil && slices.Contains(features, "message.image_input.v1")
	failed := status.Error(codes.Internal, "adapter subscription failed")
	emit := func(event *pb.Incoming) error {
		if ctx.Err() != nil || event == nil {
			return failed
		}
		if state, ok := event.Content.(*pb.Incoming_Link); ok {
			if state == nil || (state.Link != pb.LinkState_LINK_ONLINE && state.Link != pb.LinkState_LINK_OFFLINE) ||
				!proto.Equal(event, &pb.Incoming{Content: state}) {
				return failed
			}
			if state.Link == pb.LinkState_LINK_OFFLINE {
				a.mu.Lock()
				a.disconnect()
				a.mu.Unlock()
			}
			if !link {
				return nil
			}
			return s.Send(proto.CloneOf(event))
		}
		if !adapterEvent(event) {
			return failed
		}
		in := proto.CloneOf(event)
		in.MediaStream = media
		in.ImageRead = read && in.GetText() != ""
		if proto.Size(in) > 16384 {
			return failed
		}
		a.mu.Lock()
		if a.connection == nil || a.connection.id != in.ConnectionId {
			a.disconnect()
			a.generation++
			life, stop := context.WithCancel(ctx)
			a.connection = &adapterConnection{life, stop, in.ConnectionId, a.generation, media}
		}
		// Dropping just the attachment could turn a caption into a command.
		skip := in.ImageRef != "" && (!images || !a.issueImage(in))
		a.mu.Unlock()
		if skip {
			return nil
		}
		return s.Send(in)
	}
	if err := a.config.Watch(ctx, func(in *pb.Incoming) error {
		err := emit(in)
		if err != nil {
			cancel()
		}
		return err
	}); err != nil || ctx.Err() != nil {
		if s.Context().Err() != nil {
			return status.FromContextError(s.Context().Err()).Err()
		}
		return failed
	}
	return nil
}

func (a *Adapter) current() *adapterConnection {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.connection
}

func (c *adapterConnection) active(ctx context.Context) bool {
	return c != nil && c.ctx.Err() == nil && ctx.Err() == nil
}

func (c *adapterConnection) bind(ctx context.Context) (context.Context, context.CancelFunc) {
	call, cancel := context.WithCancel(ctx)
	stop := context.AfterFunc(c.ctx, cancel)
	return call, func() { stop(); cancel() }
}

func (a *Adapter) validRoute(c *adapterConnection, d *pb.Delivery) bool {
	return c != nil && c.id == d.GetConnectionId() && proto.Equal(d.GetAccount(), a.account) &&
		adapterRoom(d.Conversation) && adapterID(d.DeliveryId) && len(d.ProtoReflect().GetUnknown()) == 0
}

func (a *Adapter) allowed(ctx context.Context, c *adapterConnection, d *pb.Delivery) bool {
	return c.active(ctx) && a.config.Authorize(ctx, proto.CloneOf(d)) && c.active(ctx)
}

func rejectedDelivery() *pb.Receipt { return &pb.Receipt{Status: pb.Receipt_REJECTED} }

func adapterReceipt(r *pb.Receipt, err error) (*pb.Receipt, error) {
	// A transport error after sending does not prove rejection. Never leak
	// platform details or retry. Keep upload and delivery status independent.
	if err != nil || r == nil {
		return nil, status.Error(codes.Internal, "adapter delivery failed")
	}
	return r, nil
}

func (a *Adapter) Send(ctx context.Context, d *pb.Delivery) (*pb.Receipt, error) {
	c := a.current()
	if !c.active(ctx) || !a.validRoute(c, d) {
		return rejectedDelivery(), nil
	}
	ctx, cancel := c.bind(ctx)
	defer cancel()
	if d.ImageRef != "" {
		if d.PlainText != "" || !adapterID(d.ImageRef) {
			return rejectedDelivery(), nil
		}
		ref := a.claimImage(c, d, nil)
		if ref == nil {
			return rejectedDelivery(), nil
		}
		var stop context.CancelFunc
		ctx, stop = context.WithDeadline(ctx, ref.expires)
		defer stop()
	} else if !adapterText(d.PlainText) {
		return rejectedDelivery(), nil
	}
	if !a.allowed(ctx, c, d) {
		return rejectedDelivery(), nil
	}
	return adapterReceipt(a.config.Send(ctx, d))
}
