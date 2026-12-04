#include "pch.h"
#include "Undocumented.h"
#include "Tools.h"
#include "EnumNames.h"
#include "MFTools.h"
#include "FrameGenerator.h"

static ULONGLONG UnixMsNow();   // defined below (shared-frame reader)

HRESULT FrameGenerator::EnsureRenderTarget(UINT width, UINT height)
{
	if (!HasD3DManager())
	{
		// create a D2D1 render target from WIC bitmap
		wil::com_ptr_nothrow<ID2D1Factory> d2d1Factory;
		RETURN_IF_FAILED(D2D1CreateFactory(D2D1_FACTORY_TYPE_MULTI_THREADED, IID_PPV_ARGS(&d2d1Factory)));

		wil::com_ptr_nothrow<IWICImagingFactory> wicFactory;
		RETURN_IF_FAILED(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_ALL, IID_PPV_ARGS(&wicFactory)));

		RETURN_IF_FAILED(wicFactory->CreateBitmap(width, height, GUID_WICPixelFormat32bppPBGRA, WICBitmapCacheOnDemand, &_bitmap));

		D2D1_RENDER_TARGET_PROPERTIES props{};
		props.pixelFormat.format = DXGI_FORMAT_B8G8R8A8_UNORM;
		props.pixelFormat.alphaMode = D2D1_ALPHA_MODE_PREMULTIPLIED;
		RETURN_IF_FAILED(d2d1Factory->CreateWicBitmapRenderTarget(_bitmap.get(), props, &_renderTarget));

		RETURN_IF_FAILED(CreateRenderTargetResources(width, height));
	}

	_prevTime = MFGetSystemTime();
	_frame = 0;
	return S_OK;
}

const bool FrameGenerator::HasD3DManager() const
{
	return _texture != nullptr;
}

HRESULT FrameGenerator::SetD3DManager(IUnknown* manager, UINT width, UINT height)
{
	RETURN_HR_IF_NULL(E_POINTER, manager);
	RETURN_HR_IF(E_INVALIDARG, !width || !height);

	RETURN_IF_FAILED(manager->QueryInterface(&_dxgiManager));
	RETURN_IF_FAILED(_dxgiManager->OpenDeviceHandle(&_deviceHandle));

	wil::com_ptr_nothrow<ID3D11Device> device;
	RETURN_IF_FAILED(_dxgiManager->GetVideoService(_deviceHandle, IID_PPV_ARGS(&device)));

	// create a texture/surface to write
	CD3D11_TEXTURE2D_DESC desc
	(
		DXGI_FORMAT_B8G8R8A8_UNORM,
		width,
		height,
		1,
		1,
		D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET
	);
	RETURN_IF_FAILED(device->CreateTexture2D(&desc, nullptr, &_texture));
	wil::com_ptr_nothrow<IDXGISurface> surface;
	RETURN_IF_FAILED(_texture.copy_to(&surface));

	// create a D2D1 render target from 2D GPU surface
	wil::com_ptr_nothrow<ID2D1Factory> d2d1Factory;
	RETURN_IF_FAILED(D2D1CreateFactory(D2D1_FACTORY_TYPE_MULTI_THREADED, IID_PPV_ARGS(&d2d1Factory)));

	auto props = D2D1::RenderTargetProperties
	(
		D2D1_RENDER_TARGET_TYPE_DEFAULT,
		D2D1::PixelFormat(DXGI_FORMAT_UNKNOWN, D2D1_ALPHA_MODE_PREMULTIPLIED)
	);
	RETURN_IF_FAILED(d2d1Factory->CreateDxgiSurfaceRenderTarget(surface.get(), props, &_renderTarget));

	RETURN_IF_FAILED(CreateRenderTargetResources(width, height));

	// create GPU RGB => NV12 converter
	RETURN_IF_FAILED(CoCreateInstance(CLSID_VideoProcessorMFT, nullptr, CLSCTX_ALL, IID_PPV_ARGS(&_converter)));

	wil::com_ptr_nothrow<IMFAttributes> atts;
	RETURN_IF_FAILED(_converter->GetAttributes(&atts));
	TraceMFAttributes(atts.get(), L"VideoProcessorMFT");

	MFT_OUTPUT_STREAM_INFO info{};
	RETURN_IF_FAILED(_converter->GetOutputStreamInfo(0, &info));
	WINTRACE(L"FrameGenerator::SetD3DManager CLSID_VideoProcessorMFT flags:0x%08X size:%u alignment:%u", info.dwFlags, info.cbSize, info.cbAlignment);

	wil::com_ptr_nothrow<IMFMediaType> inputType;
	RETURN_IF_FAILED(MFCreateMediaType(&inputType));
	inputType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
	inputType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_RGB32);
	MFSetAttributeSize(inputType.get(), MF_MT_FRAME_SIZE, width, height);
	RETURN_IF_FAILED(_converter->SetInputType(0, inputType.get(), 0));

	wil::com_ptr_nothrow<IMFMediaType> outputType;
	RETURN_IF_FAILED(MFCreateMediaType(&outputType));
	outputType->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Video);
	outputType->SetGUID(MF_MT_SUBTYPE, MFVideoFormat_NV12);
	MFSetAttributeSize(outputType.get(), MF_MT_FRAME_SIZE, width, height);
	RETURN_IF_FAILED(_converter->SetOutputType(0, outputType.get(), 0));

	// make sure the video processor works on GPU
	RETURN_IF_FAILED(_converter->ProcessMessage(MFT_MESSAGE_SET_D3D_MANAGER, (ULONG_PTR)manager));
	return S_OK;
}

// common to CPU & GPU
HRESULT FrameGenerator::CreateRenderTargetResources(UINT width, UINT height)
{
	assert(_renderTarget);
	RETURN_IF_FAILED(_renderTarget->CreateSolidColorBrush(D2D1::ColorF(1, 1, 1, 1), &_whiteBrush));

	RETURN_IF_FAILED(DWriteCreateFactory(DWRITE_FACTORY_TYPE_SHARED, __uuidof(IDWriteFactory), (IUnknown**)&_dwrite));
	RETURN_IF_FAILED(_dwrite->CreateTextFormat(L"Segoe UI", nullptr, DWRITE_FONT_WEIGHT_NORMAL, DWRITE_FONT_STYLE_NORMAL, DWRITE_FONT_STRETCH_NORMAL, 40, L"", &_textFormat));
	RETURN_IF_FAILED(_textFormat->SetParagraphAlignment(DWRITE_PARAGRAPH_ALIGNMENT_CENTER));
	RETURN_IF_FAILED(_textFormat->SetTextAlignment(DWRITE_TEXT_ALIGNMENT_CENTER));
	_width = width;
	_height = height;
	return S_OK;
}

HRESULT FrameGenerator::Generate(IMFSample* sample, REFGUID format, IMFSample** outSample)
{
	RETURN_HR_IF_NULL(E_POINTER, sample);
	RETURN_HR_IF_NULL(E_POINTER, outSample);
	*outSample = nullptr;

	// Realz Two: show the latest frame from the Realz Two engine; if Realz Two is
	// not live (no fresh frame), show a calm "open Realz Two" screen instead.
	// (The sample's rainbow drew ~2,300 rectangles per frame - far too heavy.)
	Heartbeat();
	if (_renderTarget && _textFormat && _dwrite && _whiteBrush)
	{
		_renderTarget->BeginDraw();
		bool drew = false;
		if (ReadSharedFrame())
		{
			if (!_frameBitmap || _frameBitmapOwner != _renderTarget.get() || _frameBitmapFmt != _frameFmt ||
				_frameBitmap->GetPixelSize().width != _frameW || _frameBitmap->GetPixelSize().height != _frameH)
			{
				_frameBitmap.reset();
				auto pf = _frameFmt == 1 ? DXGI_FORMAT_R8G8B8A8_UNORM : DXGI_FORMAT_B8G8R8A8_UNORM;
				auto props = D2D1::BitmapProperties(D2D1::PixelFormat(pf, D2D1_ALPHA_MODE_IGNORE));
				if (SUCCEEDED(_renderTarget->CreateBitmap(D2D1::SizeU(_frameW, _frameH), props, &_frameBitmap)))
				{
					_frameBitmapOwner = _renderTarget.get();
					_frameBitmapFmt = _frameFmt;
				}
			}
			if (_frameBitmap && SUCCEEDED(_frameBitmap->CopyFromMemory(nullptr, _copy.data(), _frameW * 4)))
			{
				_renderTarget->DrawBitmap(_frameBitmap.get(), D2D1::RectF(0, 0, (FLOAT)_width, (FLOAT)_height),
					1.0f, D2D1_BITMAP_INTERPOLATION_MODE_LINEAR);
				drew = true;
			}
		}
		if (!drew)
		{
			_renderTarget->Clear(D2D1::ColorF(0.027f, 0.031f, 0.043f, 1));
			// Owner, 2026-12-01: a calm "Connecting..." (animated dots) instead of
			// instructions - shown between engines / before GO LIVE / app closed.
			wchar_t waiting[32] = L"Connecting";
			int dots = (int)((UnixMsNow() / 450) % 4);
			for (int i = 0; i < dots; i++) wcscat_s(waiting, L".");
			wil::com_ptr_nothrow<IDWriteTextLayout> layout;
			if (SUCCEEDED(_dwrite->CreateTextLayout(waiting, (UINT32)wcslen(waiting), _textFormat.get(), (FLOAT)_width, (FLOAT)_height, &layout)))
				_renderTarget->DrawTextLayout(D2D1::Point2F(0, 0), layout.get(), _whiteBrush.get());
		}
		_renderTarget->EndDraw();
	}

	// build a sample using either D3D/DXGI (GPU) or WIC (CPU)
	wil::com_ptr_nothrow<IMFMediaBuffer> mediaBuffer;
	if (HasD3DManager())
	{
		// remove all existing buffers
		RETURN_IF_FAILED(sample->RemoveAllBuffers());

		// create a buffer from this and add to sample
		RETURN_IF_FAILED(MFCreateDXGISurfaceBuffer(__uuidof(ID3D11Texture2D), _texture.get(), 0, 0, &mediaBuffer));
		RETURN_IF_FAILED(sample->AddBuffer(mediaBuffer.get()));

		// if we're on GPU & format is not RGB, convert using GPU
		if (format == MFVideoFormat_NV12)
		{
			assert(_converter);
			RETURN_IF_FAILED(_converter->ProcessInput(0, sample, 0));

			// let converter build the sample for us, note it works because we gave it the D3DManager
			MFT_OUTPUT_DATA_BUFFER buffer = {};
			DWORD status = 0;
			RETURN_IF_FAILED(_converter->ProcessOutput(0, 1, &buffer, &status));
			*outSample = buffer.pSample;
		}
		else
		{
			sample->AddRef();
			*outSample = sample;
		}

		_frame++;
		return S_OK;
	}

	RETURN_IF_FAILED(sample->GetBufferByIndex(0, &mediaBuffer));
	wil::com_ptr_nothrow<IMF2DBuffer2> buffer2D;
	BYTE* scanline;
	LONG pitch;
	BYTE* start;
	DWORD length;
	RETURN_IF_FAILED(mediaBuffer->QueryInterface(IID_PPV_ARGS(&buffer2D)));
	RETURN_IF_FAILED(buffer2D->Lock2DSize(MF2DBuffer_LockFlags_Write, &scanline, &pitch, &start, &length));

	wil::com_ptr_nothrow<IWICBitmapLock> lock;
	auto hr = _bitmap->Lock(nullptr, WICBitmapLockRead, &lock);
	// now we're using regular COM macros because we want to be sure to unlock (or we could use try/catch)
	if (SUCCEEDED(hr))
	{
		UINT w, h;
		hr = lock->GetSize(&w, &h);
		if (SUCCEEDED(hr))
		{
			UINT wicStride;
			hr = lock->GetStride(&wicStride);
			if (SUCCEEDED(hr))
			{
				UINT wicSize;
				WICInProcPointer wicPointer;
				hr = lock->GetDataPointer(&wicSize, &wicPointer);
				if (SUCCEEDED(hr))
				{
					WINTRACE(L"WIC stride:%u WIC size:%u MF pitch:%u MF length:%u frame:%u format:%s", wicStride, wicSize, pitch, length, _frame, GUID_ToStringW(format).c_str());
					if (format == MFVideoFormat_NV12)
					{
						// note we could use MF's converter too
						hr = RGB32ToNV12(wicPointer, wicSize, wicStride, w, h, scanline, length, pitch);
					}
					else
					{
						hr = (wicSize != length || wicStride != pitch) ? E_FAIL : S_OK;
						if (SUCCEEDED(hr))
						{
							if (assert_true(wicPointer)) // WIC annotation is currently wrong on GetDataPointer wicPointer arg
							{
								CopyMemory(scanline, wicPointer, length);
							}
						}
					}

					if (SUCCEEDED(hr))
					{
						_frame++;
						sample->AddRef();
						*outSample = sample;
					}
				}
			}
		}
		lock.reset();
	}

	buffer2D->Unlock2D();
	return hr;
}

// ---------------------------------------------------------------------------
// Realz Two shared frame (written by the Realz Two engine, Python side):
//   64-byte header, then BGRA pixels (width*height*4, stride = width*4)
//   0 u32 magic 'RZ2C' | 4 u32 version=1 | 8 u32 width | 12 u32 height
//   16 u32 stride | 24 u64 seq (seqlock: odd while writing) | 32 u64 unix ms
#define RZ_MAGIC 0x43325A52u
#define RZ_HEADER 64
#define RZ_MAX_W 1920
#define RZ_MAX_H 1080
#define RZ_FILE L"C:\\ProgramData\\RealzTwoCam\\frame.bin"

static ULONGLONG UnixMsNow()
{
	FILETIME ft;
	GetSystemTimePreciseAsFileTime(&ft);
	ULARGE_INTEGER u; u.LowPart = ft.dwLowDateTime; u.HighPart = ft.dwHighDateTime;
	return (u.QuadPart - 116444736000000000ULL) / 10000ULL;
}

bool FrameGenerator::ReadSharedFrame()
{
	if (!_shmView)
	{
		auto now = GetTickCount64();
		if (now - _shmLastTry < 1000) return false;   // retry at most once a second
		_shmLastTry = now;
		_shmFile = CreateFileW(RZ_FILE, GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
			nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
		if (_shmFile == INVALID_HANDLE_VALUE) return false;
		_shmMap = CreateFileMappingW(_shmFile, nullptr, PAGE_READONLY, 0, 0, nullptr);
		if (!_shmMap) { CloseHandle(_shmFile); _shmFile = INVALID_HANDLE_VALUE; return false; }
		_shmView = (const BYTE*)MapViewOfFile(_shmMap, FILE_MAP_READ, 0, 0, 0);
		if (!_shmView) { CloseHandle(_shmMap); _shmMap = nullptr; CloseHandle(_shmFile); _shmFile = INVALID_HANDLE_VALUE; return false; }
	}
	auto u32 = [this](size_t o) { return *(volatile const UINT32*)(_shmView + o); };
	auto u64 = [this](size_t o) { return *(volatile const UINT64*)(_shmView + o); };
	if (u32(0) != RZ_MAGIC) return false;
	UINT64 seq1 = u64(24);
	if (seq1 & 1) return !_copy.empty() && _frameW;             // writer busy: reuse the last good frame
	UINT w = u32(8), h = u32(12), stride = u32(16);
	UINT fmt = u32(20) == 1 ? 1 : 0;                              // 2.3+: 1 = RGBA
	if (!w || !h || w > RZ_MAX_W || h > RZ_MAX_H || stride != w * 4) return false;
	// Hold the last AI picture through short gaps (switching V2 <-> V3, a network
	// hiccup) so the call doesn't flash; only a real stop shows "Connecting...".
	if (UnixMsNow() - u64(32) > 3000) return false;
	size_t bytes = (size_t)stride * h;
	if (_copy.size() != bytes) _copy.resize(bytes);
	MemoryBarrier();
	memcpy(_copy.data(), _shmView + RZ_HEADER, bytes);
	MemoryBarrier();
	if (u64(24) != seq1) return !_copy.empty() && _frameW == w && _frameH == h;   // torn: keep previous
	_frameW = w; _frameH = h; _frameFmt = fmt;
	return true;
}

void FrameGenerator::Heartbeat()
{
	auto now = UnixMsNow();
	if (now - _hbLast < 500) return;
	_hbLast = now;
	if (_hbFile == INVALID_HANDLE_VALUE)
	{
		if (_hbLastTry && now - _hbLastTry < 5000) return;          // file missing: retry every 5 s
		_hbLastTry = now;
		_hbFile = CreateFileW(L"C:\\ProgramData\\RealzTwoCam\\reader.bin", GENERIC_WRITE,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
		if (_hbFile == INVALID_HANDLE_VALUE) return;
	}
	LARGE_INTEGER zero{};
	DWORD written = 0;
	if (!SetFilePointerEx(_hbFile, zero, nullptr, FILE_BEGIN) || !WriteFile(_hbFile, &now, sizeof(now), &written, nullptr))
	{
		CloseHandle(_hbFile);
		_hbFile = INVALID_HANDLE_VALUE;
	}
}
