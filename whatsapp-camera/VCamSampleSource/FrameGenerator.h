#pragma once
#include <vector>

class FrameGenerator
{
	UINT _width;
	UINT _height;
	ULONGLONG _frame;
	MFTIME _prevTime;
	UINT _fps;
	HANDLE _deviceHandle;
	wil::com_ptr_nothrow<ID3D11Texture2D> _texture;
	wil::com_ptr_nothrow<ID2D1RenderTarget> _renderTarget;
	wil::com_ptr_nothrow<ID2D1SolidColorBrush> _whiteBrush;
	wil::com_ptr_nothrow<IDWriteTextFormat> _textFormat;
	wil::com_ptr_nothrow<IDWriteFactory> _dwrite;
	wil::com_ptr_nothrow<IMFTransform> _converter;
	wil::com_ptr_nothrow<IWICBitmap> _bitmap;
	wil::com_ptr_nothrow<IMFDXGIDeviceManager> _dxgiManager;

	// Realz Two: latest processed frame, shared by the Realz Two engine through a
	// file mapping (C:\ProgramData\RealzTwoCam\frame.bin) - readable from the
	// Windows Frame Server service, which runs in another session.
	HANDLE _shmFile;
	HANDLE _shmMap;
	const BYTE* _shmView;
	ULONGLONG _shmLastTry;
	std::vector<BYTE> _copy;
	UINT _frameW;
	UINT _frameH;
	UINT _frameFmt;            // 0 = BGRA (old apps), 1 = RGBA (2.3+: no conversion in the app)
	UINT _frameBitmapFmt;
	wil::com_ptr_nothrow<ID2D1Bitmap> _frameBitmap;
	ID2D1RenderTarget* _frameBitmapOwner;
	bool ReadSharedFrame();
	// "An app is using Realz Two Cam" heartbeat (2.3+): C:\ProgramData\RealzTwoCam\reader.bin
	// gets the time every ~0.5 s while a client (WhatsApp, Zoom...) pulls frames, so
	// Realz Two only sends pictures when someone is actually watching.
	HANDLE _hbFile;
	ULONGLONG _hbLast;
	ULONGLONG _hbLastTry;
	void Heartbeat();

	HRESULT CreateRenderTargetResources(UINT width, UINT height);

public:
	FrameGenerator() :
		_width(0),
		_height(0),
		_frame(0),
		_fps(0),
		_deviceHandle(nullptr),
		_prevTime(MFGetSystemTime()),
		_shmFile(INVALID_HANDLE_VALUE),
		_shmMap(nullptr),
		_shmView(nullptr),
		_shmLastTry(0),
		_frameW(0),
		_frameH(0),
		_frameFmt(0),
		_frameBitmapFmt(0),
		_frameBitmapOwner(nullptr),
		_hbFile(INVALID_HANDLE_VALUE),
		_hbLast(0),
		_hbLastTry(0)
	{

	}

	~FrameGenerator()
	{
		if (_shmView) UnmapViewOfFile(_shmView);
		if (_shmMap) CloseHandle(_shmMap);
		if (_shmFile != INVALID_HANDLE_VALUE) CloseHandle(_shmFile);
		if (_hbFile != INVALID_HANDLE_VALUE) CloseHandle(_hbFile);
		if (_dxgiManager && _deviceHandle)
		{
			auto hr = _dxgiManager->CloseDeviceHandle(_deviceHandle); // don't report error at that point
			if (FAILED(hr))
			{
				WINTRACE(L"FrameGenerator CloseDeviceHandle: 0x%08X", hr);
			}
		}
	}

	HRESULT SetD3DManager(IUnknown* manager, UINT width, UINT height);
	const bool HasD3DManager() const;
	HRESULT EnsureRenderTarget(UINT width, UINT height);
	HRESULT Generate(IMFSample* sample, REFGUID format, IMFSample** outSample);
};