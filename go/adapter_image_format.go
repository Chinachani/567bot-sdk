package bot567

import (
	"bufio"
	"bytes"
	"compress/zlib"
	"encoding/binary"
	"image"
	"image/jpeg"
	"image/png"
	"io"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
)

// adapterImageHeader validates the original bytes for an Adapter.ReadImage stream.
func adapterImageHeader(data []byte) *pb.MediaHeader {
	if len(data) == 0 || len(data) > 4<<20 {
		return nil
	}
	validSize := func(c image.Config, err error) bool {
		return err == nil && c.Width > 0 && c.Width <= 4096 && c.Height > 0 && c.Height <= 4096 &&
			c.Width*c.Height <= 2_500_000
	}

	switch {
	case bytes.HasPrefix(data, []byte("\x89PNG\r\n\x1a\n")):
		if !validSize(png.DecodeConfig(bytes.NewReader(data))) || !adapterStaticPNG(data) {
			return nil
		}
		return &pb.MediaHeader{Name: "input.png", Mime: "image/png", Size: uint32(len(data))}
	case bytes.HasPrefix(data, []byte("\xff\xd8\xff")):
		if !validSize(jpeg.DecodeConfig(bytes.NewReader(data))) || !adapterJPEGSegments(data[2:]) {
			return nil
		}
		if _, err := jpeg.Decode(bytes.NewReader(data)); err != nil {
			return nil
		}
		return &pb.MediaHeader{Name: "input.jpg", Mime: "image/jpeg", Size: uint32(len(data))}
	}
	return nil
}

// image/png checks CRCs and pixels but skips unknown chunks and stops at IEND.
func adapterStaticPNG(data []byte) bool {
	start, end := 0, 0
	for pos := 8; pos+12 <= len(data); {
		size := binary.BigEndian.Uint32(data[pos:])
		if size > uint32(len(data)-pos-12) {
			return false
		}
		next := pos + 12 + int(size)
		kind := data[pos+4 : pos+8]
		switch string(kind) {
		case "IHDR", "PLTE":
			// The decoder validates these chunks and their order.
		case "IDAT":
			if start == 0 {
				start = pos
			} else if pos != end {
				return false
			}
			end = next
		case "IEND":
			if next != len(data) || start == 0 {
				return false
			}
			if _, err := png.Decode(bytes.NewReader(data)); err != nil {
				return false
			}
			// The decoder may read past the zlib trailer or ignore extra IDATs.
			// Recheck the already size-validated stream with exact byte accounting.
			src := bufio.NewReader(&adapterIDATReader{chunks: data[start:end]})
			z, err := zlib.NewReader(src)
			if err != nil {
				return false
			}
			defer z.Close()
			if _, err := io.Copy(io.Discard, z); err != nil {
				return false
			}
			_, err = src.ReadByte()
			return err == io.EOF
		case "acTL", "fcTL", "fdAT":
			return false
		default:
			if kind[0] < 'a' || kind[0] > 'z' {
				return false
			}
			for _, b := range kind[1:] {
				if (b < 'A' || b > 'Z') && (b < 'a' || b > 'z') {
					return false
				}
			}
		}
		pos = next
	}
	return false
}

// Read consecutive, bounds-checked IDAT payloads without joining them in memory.
type adapterIDATReader struct {
	chunks, payload []byte
}

func (r *adapterIDATReader) Read(p []byte) (int, error) {
	for len(r.payload) == 0 {
		if len(r.chunks) == 0 {
			return 0, io.EOF
		}
		size := binary.BigEndian.Uint32(r.chunks)
		r.payload = r.chunks[8 : 8+size]
		r.chunks = r.chunks[12+size:]
	}
	n := copy(p, r.payload)
	r.payload = r.payload[n:]
	return n, nil
}

// Skip length-delimited metadata, which may contain an embedded thumbnail.
// Only the outer JPEG's first EOI may terminate the stream.
func adapterJPEGSegments(data []byte) bool {
	quantization, huffman := false, false
	for len(data) >= 2 && data[0] == 0xff {
		marker := data[1]
		if marker == 0xff {
			data = data[1:]
			continue
		}
		data = data[2:]
		if marker == 0xd9 {
			return len(data) == 0
		}
		if len(data) < 2 {
			return false
		}
		size := int(binary.BigEndian.Uint16(data))
		if size < 2 || size > len(data) {
			return false
		}
		payload := data[2:size]
		data = data[size:]
		switch {
		case marker == 0 || marker >= 0xd0 && marker <= 0xd7:
			return false
		case marker == 0xe2 && bytes.HasPrefix(payload, []byte("MPF\x00")):
			return false
		case marker == 0xdb:
			if size < 67 {
				return false
			}
			quantization = true
		case marker == 0xc4:
			if size < 20 {
				return false
			}
			huffman = true
		case marker == 0xda:
			if !quantization || !huffman {
				return false
			}
			// Stuffed bytes and restart markers are part of the scan.
			for {
				i := bytes.IndexByte(data, 0xff)
				if i < 0 || i+1 >= len(data) {
					return false
				}
				data = data[i:]
				if data[1] != 0 && (data[1] < 0xd0 || data[1] > 0xd7) {
					break
				}
				data = data[2:]
			}
		}
	}
	return false
}
