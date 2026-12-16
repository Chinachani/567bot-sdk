// Package bot567 serves trusted local V2 plugins on a private Unix socket.
package bot567

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"github.com/Chinachani/567bot-protocol/stream"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/local"
	"google.golang.org/grpc/status"
)

type Plugin struct {
	pb.UnimplementedPluginServer
	ID                 string
	Commands, Handlers []string
	RequiredFeatures   []string
	OnEvent            func(context.Context, *pb.Event) (*pb.Message, error)
	// OnStream replaces OnEvent for calls with media limits. Exactly one
	// of message and media must be set. The SDK closes the supplied reader.
	OnStream func(context.Context, *pb.Event) (*pb.Message, *Media, error)
}

type Media struct {
	Name, MIME string
	Size       uint32
	Source     io.ReadCloser
	Actions    *pb.PhotoActions // Optional on plugin PNG/JPEG replies only.
}

func (p *Plugin) Handshake(_ context.Context, h *pb.Hello) (*pb.Manifest, error) {
	if h.GetApiVersion() != 2 || slices.ContainsFunc(p.RequiredFeatures, func(f string) bool { return !slices.Contains(h.Features, f) }) {
		return nil, status.Error(codes.FailedPrecondition, "unsupported API")
	}
	return &pb.Manifest{ApiVersion: 2, PluginId: p.ID, Commands: p.Commands, Handlers: p.Handlers, RequiredFeatures: p.RequiredFeatures}, nil
}

func (p *Plugin) allowed(e *pb.Event) bool {
	switch v := e.GetContent().(type) {
	case *pb.Event_Text:
		cmd, _, _ := strings.Cut(v.Text, " ")
		return slices.Contains(p.Commands, cmd)
	case *pb.Event_Handler:
		return slices.Contains(p.Handlers, v.Handler)
	}
	return false
}

func (p *Plugin) Handle(ctx context.Context, e *pb.Event) (*pb.Message, error) {
	if p.allowed(e) {
		return p.OnEvent(ctx, e)
	}
	return nil, status.Error(codes.PermissionDenied, "unregistered operation")
}

func (p *Plugin) HandleStream(e *pb.Event, s grpc.ServerStreamingServer[pb.ReplyFrame]) error {
	if !p.allowed(e) || p.OnStream == nil || len(e.MediaLimits) == 0 {
		return status.Error(codes.PermissionDenied, "stream unavailable")
	}
	allowPhoto := e.PhotoActions
	limits := make(map[string]uint32, len(e.MediaLimits))
	for _, limit := range e.MediaLimits {
		limits[limit.GetMime()] = max(limits[limit.GetMime()], limit.GetMaxBytes())
	}
	msg, media, err := p.OnStream(s.Context(), e)
	if media != nil && media.Source != nil {
		defer media.Source.Close()
	}
	if err != nil || (msg == nil) == (media == nil) {
		return status.Error(codes.Internal, "invalid stream reply")
	}
	if msg != nil {
		return s.Send(&pb.ReplyFrame{Content: &pb.ReplyFrame_Message{Message: msg}})
	}
	if media.Size == 0 || media.Size > limits[media.MIME] || media.Source == nil {
		return status.Error(codes.InvalidArgument, "media unavailable")
	}
	header := &pb.MediaHeader{Name: media.Name, Mime: media.MIME, Size: media.Size}
	send := s.Send
	if actions := media.Actions; actions != nil {
		if !allowPhoto {
			return status.Error(codes.PermissionDenied, "photo actions unavailable")
		}
		if media.MIME != "image/png" && media.MIME != "image/jpeg" {
			return status.Error(codes.InvalidArgument, "unsupported photo type")
		}
		if len(p.Commands) == 0 || validatePhotoActions(actions, p.Commands) != nil {
			return status.Error(codes.InvalidArgument, "invalid photo actions")
		}
		send = func(frame *pb.ReplyFrame) error {
			if h := frame.GetMedia(); h != nil {
				frame = &pb.ReplyFrame{Content: &pb.ReplyFrame_Photo{Photo: &pb.PhotoReply{Media: h, Actions: actions}}}
			}
			return s.Send(frame)
		}
	}
	if stream.Send(s.Context(), header, media.Source, send) != nil {
		return status.Error(codes.Internal, "media incomplete")
	}
	return nil
}

func (p *Plugin) Serve(ctx context.Context, path string) error {
	if p.OnEvent == nil {
		return errors.New("missing plugin handler")
	}
	return serve(ctx, path, func(s *grpc.Server) { pb.RegisterPluginServer(s, p) })
}

// ServeAdapter is a distinct endpoint. It never registers plugin methods.
func ServeAdapter(ctx context.Context, path string, a pb.AdapterServer) error {
	if a == nil {
		return errors.New("missing adapter")
	}
	return serve(ctx, path, func(s *grpc.Server) { pb.RegisterAdapterServer(s, a) })
}

func serve(ctx context.Context, path string, register func(*grpc.Server)) error {
	dir := filepath.Dir(path)
	info, err := os.Lstat(dir)
	resolved, resolveErr := filepath.EvalSymlinks(dir)
	if err != nil || resolveErr != nil || resolved != dir || !filepath.IsAbs(path) ||
		filepath.Clean(path) != path || !info.IsDir() || info.Mode().Perm()&0077 != 0 ||
		int(info.Sys().(*syscall.Stat_t).Uid) != os.Getuid() || strings.ContainsAny(path, "?#%") {
		return errors.New("invalid worker or socket directory")
	}
	listener, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	defer listener.Close()
	s := grpc.NewServer(grpc.Creds(local.NewCredentials()), grpc.MaxRecvMsgSize(65536), grpc.MaxSendMsgSize(65536), grpc.MaxConcurrentStreams(16))
	register(s)
	stop := context.AfterFunc(ctx, s.Stop)
	defer stop()
	return s.Serve(listener)
}
