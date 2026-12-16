package bot567

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/jpeg"
	"image/png"
	"testing"

	pb "github.com/Chinachani/567bot-protocol/bot567/v2"
	"google.golang.org/protobuf/proto"
)

func adapterTestImage(t *testing.T, format string, width, height int) []byte {
	t.Helper()
	img := image.NewGray(image.Rect(0, 0, width, height))
	var buf bytes.Buffer
	var err error
	switch format {
	case "png":
		err = png.Encode(&buf, img)
	case "jpg":
		err = jpeg.Encode(&buf, img, nil)
	default:
		t.Fatal("unknown format")
	}
	if err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func checkAdapterImage(t *testing.T, data []byte, format string) {
	t.Helper()
	var want *pb.MediaHeader
	switch format {
	case "png":
		want = &pb.MediaHeader{Name: "input.png", Mime: "image/png", Size: uint32(len(data))}
	case "jpg":
		want = &pb.MediaHeader{Name: "input.jpg", Mime: "image/jpeg", Size: uint32(len(data))}
	case "":
	default:
		t.Fatal("unknown format")
	}
	before := bytes.Clone(data)
	got := adapterImageHeader(data)
	if !proto.Equal(got, want) {
		t.Fatalf("got %v, want %v for %d bytes", got, want, len(data))
	}
	if !bytes.Equal(data, before) {
		t.Fatal("modified image source")
	}
}

func TestAdapterImageLimits(t *testing.T) {
	for _, data := range [][]byte{nil, {}, []byte("GIF89a"), []byte("not an image")} {
		checkAdapterImage(t, data, "")
	}
	for _, format := range []string{"png", "jpg"} {
		t.Run(format, func(t *testing.T) {
			wide := adapterTestImage(t, format, 4096, 1)
			t.Logf("4096x1 %s: len=%d cap=%d", format, len(wide), cap(wide))
			checkAdapterImage(t, wide, format)
			// Chunk boundaries depend only on the visible bytes, including
			// when the caller reuses a larger receive buffer.
			checkAdapterImage(t, wide[:len(wide):len(wide)], format)
			buffer := append(bytes.Clone(wide), 0xff)
			checkAdapterImage(t, buffer[:len(wide)], format)
			if buffer[len(wide)] != 0xff {
				t.Fatal("overwrote the byte after the image")
			}
			checkAdapterImage(t, adapterTestImage(t, format, 1, 4096), format)
			checkAdapterImage(t, adapterTestImage(t, format, 2500, 1000), format)
			checkAdapterImage(t, adapterTestImage(t, format, 4097, 1), "")
			checkAdapterImage(t, adapterTestImage(t, format, 1, 4097), "")
			checkAdapterImage(t, adapterTestImage(t, format, 2501, 1000), "")

			data := adapterTestImage(t, format, 1, 1)
			for i := range data {
				checkAdapterImage(t, data[:i], "")
			}
			checkAdapterImage(t, bytes.Repeat(data, 2), "")
			checkAdapterImage(t, append(bytes.Clone(data), 0), "")
		})
	}
}

func adapterTestChunk(kind string, payload []byte) []byte {
	chunk := binary.BigEndian.AppendUint32(nil, uint32(len(payload)))
	chunk = append(chunk, kind...)
	chunk = append(chunk, payload...)
	return binary.BigEndian.AppendUint32(chunk, crc32.ChecksumIEEE(chunk[4:]))
}

func TestAdapterImagePNG(t *testing.T) {
	data := adapterTestImage(t, "png", 2, 2)
	// The small grayscale fixture has just IHDR, IDAT and IEND.
	header, compressed, end := data[:33], data[41:len(data)-16], data[len(data)-12:]
	withChunk := func(kind string, payload []byte) []byte {
		return bytes.Join([][]byte{header, adapterTestChunk(kind, payload), data[33:]}, nil)
	}
	padding := make([]byte, (4<<20)+1-len(data)-12)
	checkAdapterImage(t, withChunk("paDd", padding[:len(padding)-1]), "png")
	checkAdapterImage(t, withChunk("paDd", padding), "")
	checkAdapterImage(t, withChunk("tEXt", []byte("note\x00acTL fcTL fdAT IEND")), "png")
	for _, kind := range []string{"acTL", "fcTL", "fdAT", "ABCD", "a123"} {
		checkAdapterImage(t, withChunk(kind, make([]byte, 8)), "")
	}
	first := adapterTestChunk("IDAT", compressed[:4])
	last := adapterTestChunk("IDAT", compressed[4:])
	checkAdapterImage(t, bytes.Join([][]byte{header, first, last, end}, nil), "png")
	checkAdapterImage(t, bytes.Join([][]byte{header, first, adapterTestChunk("paDd", nil), last, end}, nil), "")
	checkAdapterImage(t, bytes.Join([][]byte{header, adapterTestChunk("IDAT", []byte("broken")), end}, nil), "")
	t.Run("extra compressed stream", func(t *testing.T) {
		twice := adapterTestChunk("IDAT", bytes.Repeat(compressed, 2))
		checkAdapterImage(t, bytes.Join([][]byte{header, twice, end}, nil), "")
	})
	t.Run("extra IDAT", func(t *testing.T) {
		checkAdapterImage(t, bytes.Join([][]byte{header, first, last, first, last, end}, nil), "")
	})
	badCRC := bytes.Clone(data)
	badCRC[len(data)-13] ^= 1
	checkAdapterImage(t, badCRC, "")
	badLength := bytes.Clone(data)
	binary.BigEndian.PutUint32(badLength[33:], 0xffffffff)
	checkAdapterImage(t, badLength, "")
}

func TestAdapterImageJPEG(t *testing.T) {
	data := adapterTestImage(t, "jpg", 8, 8)
	withSegment := func(marker byte, payload []byte) []byte {
		segment := binary.BigEndian.AppendUint16([]byte{0xff, marker}, uint16(len(payload)+2))
		return bytes.Join([][]byte{data[:2], segment, payload, data[2:]}, nil)
	}
	checkAdapterImage(t, withSegment(0xe1, append([]byte("Exif\x00\x00"), data...)), "jpg")
	checkAdapterImage(t, withSegment(0xe2, []byte("ICC_PROFILE\x00MPF\x00")), "jpg")
	checkAdapterImage(t, withSegment(0xe2, []byte("MPF\x00")), "")
	checkAdapterImage(t, withSegment(0xdb, nil), "")
	checkAdapterImage(t, withSegment(0xc4, nil), "")
	checkAdapterImage(t, []byte{0xff, 0xd8, 0xff, 0xd9}, "")
	checkAdapterImage(t, []byte{0xff, 0xd8, 0xff, 0xe1, 0, 1, 0xff, 0xd9}, "")

	scan := bytes.Index(data, []byte{0xff, 0xda})
	start := scan + 2 + int(binary.BigEndian.Uint16(data[scan+2:]))
	checkAdapterImage(t, bytes.Join([][]byte{data[:start], {0xff, 0xd9}}, nil), "")
	mpf := []byte("\xff\xe2\x00\x06MPF\x00")
	checkAdapterImage(t, bytes.Join([][]byte{data[:len(data)-2], mpf, {0xff, 0xd9}}, nil), "")

	// Reuse the grayscale tables for a progressive 8x8 block of mid-gray:
	// DC difference zero (00) and AC end-of-block (1010), padded with ones.
	header := bytes.Clone(data[:scan])
	header[bytes.Index(header, []byte{0xff, 0xc0})+1] = 0xc2
	dc := []byte{0xff, 0xda, 0, 8, 1, 1, 0, 0, 0, 0, 0x3f}
	ac := []byte{0xff, 0xda, 0, 8, 1, 1, 0, 1, 63, 0, 0xaf}
	checkAdapterImage(t, bytes.Join([][]byte{header, dc, ac, {0xff, 0xd9}}, nil), "jpg")
	checkAdapterImage(t, bytes.Join([][]byte{header, dc, mpf, ac, {0xff, 0xd9}}, nil), "")
}
