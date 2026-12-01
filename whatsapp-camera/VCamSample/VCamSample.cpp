#include "framework.h"
#include "tools.h"
#include "VCamSample.h"

#define MAX_LOADSTRING 100

// 3cad447d-f283-4af4-a3b2-6f5363309f52
static GUID CLSID_VCam = { 0x2bf37a7b,0x05e4,0x4779,{0xa4,0xd6,0x81,0x03,0x5d,0xb7,0x59,0x71} };

HINSTANCE _instance;
WCHAR _title[MAX_LOADSTRING];
WCHAR _windowClass[MAX_LOADSTRING];
wil::com_ptr_nothrow<IMFVirtualCamera> _vcam;
DWORD _vcamCookie;

ATOM MyRegisterClass(HINSTANCE hInstance);
HWND InitInstance(HINSTANCE, int);
LRESULT CALLBACK WndProc(HWND, UINT, WPARAM, LPARAM);
INT_PTR CALLBACK About(HWND, UINT, WPARAM, LPARAM);
HRESULT RegisterVirtualCamera();
HRESULT UnregisterVirtualCamera();

// ---------------------------------------------------------------------------
// Realz Two Cam host (2026-12-01). Modes (all quiet, no windows):
//   /register      admin: create the camera PERMANENTLY (MFVirtualCameraLifetime_System,
//                  all users). It survives restarts; nothing needs to stay running.
//                  Writes C:\ProgramData\RealzTwoCam\vcam-mode.txt = "system" on success.
//   /unregister    admin: remove that permanent camera (uninstall).
//   /session <pid> fallback: keep a per-user camera alive while Realz Two (pid) runs.
//   (no argument)  the original test window, for support/diagnostics.
// Exit code 0 = success.
static bool _quiet = false;
static const wchar_t* CAM_NAME = L"Realz Two Cam";

static HRESULT CreateCam(MFVirtualCameraLifetime lifetime, MFVirtualCameraAccess access)
{
	auto clsid = GUID_ToStringW(CLSID_VCam);
	return MFCreateVirtualCamera(MFVirtualCameraType_SoftwareCameraSource, lifetime, access,
		CAM_NAME, clsid.c_str(), nullptr, 0, &_vcam);
}

static void WriteModeFile(const wchar_t* text)
{
	CreateDirectoryW(L"C:\ProgramData\RealzTwoCam", nullptr);
	auto h = CreateFileW(L"C:\ProgramData\RealzTwoCam\vcam-mode.txt", GENERIC_WRITE, FILE_SHARE_READ,
		nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
	if (h == INVALID_HANDLE_VALUE) return;
	char buf[32]{};
	auto n = WideCharToMultiByte(CP_ACP, 0, text, -1, buf, sizeof(buf), nullptr, nullptr);
	DWORD written = 0;
	if (n > 1) WriteFile(h, buf, (DWORD)(n - 1), &written, nullptr);
	CloseHandle(h);
}

static int RunQuiet(int argc, wchar_t** argv)
{
	std::wstring mode = argv[1];
	if (FAILED(MFStartup(MF_VERSION))) return 2;
	int rc = 1;
	if (mode == L"/register")
	{
		// Remove any older copy first so a reinstall/upgrade starts clean.
		if (SUCCEEDED(CreateCam(MFVirtualCameraLifetime_System, MFVirtualCameraAccess_AllUsers)))
		{
			_vcam->Remove();
			_vcam.reset();
		}
		if (SUCCEEDED(CreateCam(MFVirtualCameraLifetime_System, MFVirtualCameraAccess_AllUsers)) &&
			SUCCEEDED(_vcam->Start(nullptr)))
		{
			WriteModeFile(L"system");
			rc = 0;
		}
		_vcam.reset();   // do NOT Remove: a System-lifetime camera stays after we exit
	}
	else if (mode == L"/unregister")
	{
		if (SUCCEEDED(CreateCam(MFVirtualCameraLifetime_System, MFVirtualCameraAccess_AllUsers)))
		{
			_vcam->Remove();
			_vcam.reset();
		}
		DeleteFileW(L"C:\ProgramData\RealzTwoCam\vcam-mode.txt");
		rc = 0;
	}
	else if (mode == L"/session")
	{
		DWORD pid = argc > 2 ? (DWORD)_wtoi(argv[2]) : 0;
		HANDLE parent = pid ? OpenProcess(SYNCHRONIZE, FALSE, pid) : nullptr;
		if (SUCCEEDED(CreateCam(MFVirtualCameraLifetime_Session, MFVirtualCameraAccess_CurrentUser)) &&
			SUCCEEDED(_vcam->Start(nullptr)))
		{
			rc = 0;
			// Live until Realz Two exits (or we're told to quit).
			for (;;)
			{
				DWORD w = MsgWaitForMultipleObjects(parent ? 1 : 0, parent ? &parent : nullptr, FALSE, INFINITE, QS_ALLINPUT);
				if (parent && w == WAIT_OBJECT_0) break;
				MSG msg; bool quit = false;
				while (PeekMessage(&msg, nullptr, 0, 0, PM_REMOVE))
				{
					if (msg.message == WM_QUIT) quit = true;
					DispatchMessage(&msg);
				}
				if (quit) break;
			}
			_vcam->Remove();
		}
		if (parent) CloseHandle(parent);
		_vcam.reset();
	}
	MFShutdown();
	return rc;
}

int APIENTRY wWinMain(_In_ HINSTANCE hInstance, _In_opt_ HINSTANCE hPrevInstance, _In_ LPWSTR lpCmdLine, _In_ int nCmdShow)
{
	UNREFERENCED_PARAMETER(hPrevInstance);
	UNREFERENCED_PARAMETER(lpCmdLine);

	// set tracing & CRT leak tracking
	WinTraceRegister();
	WINTRACE(L"WinMain starting '%s'", GetCommandLineW());
	_CrtSetReportMode(_CRT_WARN, _CRTDBG_MODE_DEBUG);

	int argc = 0;
	auto argv = CommandLineToArgvW(GetCommandLineW(), &argc);
	_quiet = argv && argc > 1;

	wil::SetResultLoggingCallback([](wil::FailureInfo const& failure) noexcept
		{
			wchar_t str[2048];
			if (SUCCEEDED(wil::GetFailureLogString(str, _countof(str), failure)))
			{
				WinTrace(2, 0, str); // 2 => error
#ifndef _DEBUG
				if (!_quiet)
					TaskDialog(nullptr, nullptr, _title, L"A fatal error has occured. Press OK to terminate.", str, TDCBF_OK_BUTTON, TD_WARNING_ICON, nullptr);
#endif
			}
		});

	if (_quiet)
	{
		winrt::init_apartment();
		int rc = RunQuiet(argc, argv);
		LocalFree(argv);
		WinTraceUnregister();
		return rc;
	}
	if (argv) LocalFree(argv);

	LoadStringW(hInstance, IDS_APP_TITLE, _title, MAX_LOADSTRING);
	// Realz Two: the name apps (WhatsApp, Zoom...) show in their camera list.
	wcscpy_s(_title, L"Realz Two Cam");
	LoadStringW(hInstance, IDC_VCAMSAMPLE, _windowClass, MAX_LOADSTRING);
	MyRegisterClass(hInstance);
	auto hwnd = InitInstance(hInstance, nCmdShow);
	if (hwnd)
	{
		winrt::init_apartment();
		if (SUCCEEDED(MFStartup(MF_VERSION)))
		{
			TASKDIALOGCONFIG config{};
			config.cbSize = sizeof(TASKDIALOGCONFIG);
			config.hInstance = hInstance;
			config.hwndParent = hwnd;
			config.pszWindowTitle = _title;
			config.dwCommonButtons = TDCBF_CLOSE_BUTTON;
			auto hr = RegisterVirtualCamera();
			if (SUCCEEDED(hr))
			{
				config.pszMainInstruction = L"Realz Two Cam test is running. Open WhatsApp or the Windows Camera app to see it.\nPress Close to stop.";
				config.pszMainIcon = TD_INFORMATION_ICON;
				TaskDialogIndirect(&config, nullptr, nullptr, nullptr);
				UnregisterVirtualCamera();
			}
			else
			{
				config.pszMainInstruction = L"Realz Two Cam could not be started. Reinstall Realz Two Cam.\nPress Close to exit.";
				wchar_t text[1024];
				wchar_t errorText[256];
				FormatMessage(FORMAT_MESSAGE_FROM_SYSTEM | FORMAT_MESSAGE_IGNORE_INSERTS, nullptr, hr, 0, errorText, _countof(errorText), nullptr);
				wsprintf(text, L"Error 0x%08X (%u): %s", hr, hr, errorText);
				config.pszContent = text;
				config.pszMainIcon = TD_ERROR_ICON;
				TaskDialogIndirect(&config, nullptr, nullptr, nullptr);
			}

			_vcam.reset();
			MFShutdown();
		}
	}

	// cleanup & CRT leak checks
	_CrtDumpMemoryLeaks();
	WINTRACE(L"WinMain exiting '%s'", GetCommandLineW());
	WinTraceUnregister();
	return 0;
}

HRESULT RegisterVirtualCamera()
{
	RETURN_IF_FAILED_MSG(CreateCam(MFVirtualCameraLifetime_Session, MFVirtualCameraAccess_CurrentUser),
		"Failed to create virtual camera");
	RETURN_IF_FAILED_MSG(_vcam->Start(nullptr), "Cannot start VCam");
	return S_OK;
}

HRESULT UnregisterVirtualCamera()
{
	if (!_vcam)
		return S_OK;
	// NOTE: we don't call Shutdown or this will cause 2 Shutdown calls to the media source and will prevent proper removing
	auto hr = _vcam->Remove();
	WINTRACE(L"Remove VCam hr:0x%08X", hr);
	return S_OK;
}

ATOM MyRegisterClass(HINSTANCE instance)
{
	WNDCLASSEXW wcex{};
	wcex.cbSize = sizeof(WNDCLASSEX);
	wcex.style = CS_HREDRAW | CS_VREDRAW;
	wcex.lpfnWndProc = WndProc;
	wcex.hInstance = instance;
	wcex.hIcon = LoadIcon(instance, MAKEINTRESOURCE(IDI_VCAMSAMPLE));
	wcex.hCursor = LoadCursor(nullptr, IDC_ARROW);
	wcex.hbrBackground = (HBRUSH)(COLOR_WINDOW + 1);
	wcex.lpszMenuName = MAKEINTRESOURCEW(IDC_VCAMSAMPLE);
	wcex.lpszClassName = _windowClass;
	wcex.hIconSm = LoadIcon(wcex.hInstance, MAKEINTRESOURCE(IDI_SMALL));
	return RegisterClassExW(&wcex);
}

HWND InitInstance(HINSTANCE instance, int cmd)
{
	_instance = instance;
	auto hwnd = CreateWindowW(_windowClass, _title, WS_OVERLAPPEDWINDOW, 0, 0, 600, 400, nullptr, nullptr, instance, nullptr);
	if (!hwnd)
		return nullptr;

	CenterWindow(hwnd);
	ShowWindow(hwnd, cmd);
	UpdateWindow(hwnd);
	return hwnd;
}

LRESULT CALLBACK WndProc(HWND hwnd, UINT message, WPARAM wParam, LPARAM lParam)
{
	//#if _DEBUG
	//	if (message != WM_NCMOUSEMOVE && message != WM_MOUSEMOVE && message != WM_SETCURSOR && message != WM_NCHITTEST && message != WM_MOUSELEAVE &&
	//		message != WM_GETICON && message != WM_PAINT)
	//	{
	//		if (message == 147 || message == 148)
	//		{
	//			WINTRACE("msg:%u 0x%08X (%s)", message, message, WM_ToString(message).c_str());
	//		}
	//	}
	//#endif

	switch (message)
	{
	case WM_COMMAND:
	{
		auto wmId = LOWORD(wParam);
		switch (wmId)
		{
		case IDM_ABOUT:
			DialogBox(_instance, MAKEINTRESOURCE(IDD_ABOUTBOX), hwnd, About);
			break;

		case IDM_EXIT:
			DestroyWindow(hwnd);
			break;
		default:
			return DefWindowProc(hwnd, message, wParam, lParam);
		}
	}
	break;

	case WM_PAINT:
	{
		PAINTSTRUCT ps;
		auto hdc = BeginPaint(hwnd, &ps);
		// TODO: Add any drawing code that uses hdc here...
		EndPaint(hwnd, &ps);
	}
	break;

	case WM_DESTROY:
		PostQuitMessage(0);
		break;

	default:
		return DefWindowProc(hwnd, message, wParam, lParam);
	}
	return 0;
}

INT_PTR CALLBACK About(HWND hwnd, UINT message, WPARAM wParam, LPARAM lParam)
{
	UNREFERENCED_PARAMETER(lParam);
	switch (message)
	{
	case WM_INITDIALOG:
		return (INT_PTR)TRUE;

	case WM_COMMAND:
		if (LOWORD(wParam) == IDOK || LOWORD(wParam) == IDCANCEL)
		{
			EndDialog(hwnd, LOWORD(wParam));
			return (INT_PTR)TRUE;
		}
		break;
	}
	return (INT_PTR)FALSE;
}
