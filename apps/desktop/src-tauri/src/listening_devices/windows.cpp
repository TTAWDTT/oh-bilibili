#include <windows.h>
#include <initguid.h>
#include <mmdeviceapi.h>
#include <functiondiscoverykeys_devpkey.h>
#include <cwchar>

enum { RouteUnknown, RouteHeadphones, RouteSpeakers, RouteOther, RouteDisconnected };
using Notify = void (*)(const wchar_t *, size_t, bool, bool);

class EndpointReader {
    HRESULT apartment;
public:
    IMMDeviceEnumerator *devices = nullptr;
    explicit EndpointReader(DWORD model) : apartment(CoInitializeEx(nullptr, model)) {
        if (SUCCEEDED(apartment) || apartment == RPC_E_CHANGED_MODE)
            CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_INPROC_SERVER,
                             __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(&devices));
    }
    ~EndpointReader() {
        if (devices) devices->Release();
        if (SUCCEEDED(apartment)) CoUninitialize();
    }
};

extern "C" unsigned listen_endpoint_kind(const wchar_t *id) {
    if (!id) return RouteDisconnected;
    thread_local EndpointReader reader(COINIT_MULTITHREADED);
    IMMDevice *device = nullptr;
    if (!reader.devices || FAILED(reader.devices->GetDevice(id, &device))) return RouteUnknown;
    IPropertyStore *store = nullptr;
    HRESULT hr = device->OpenPropertyStore(STGM_READ, &store);
    device->Release();
    if (FAILED(hr)) return RouteUnknown;
    PROPVARIANT form = {};
    hr = store->GetValue(PKEY_AudioEndpoint_FormFactor, &form);
    store->Release();
    unsigned result = RouteUnknown;
    if (SUCCEEDED(hr) && form.vt == VT_UI4) {
        switch (form.ulVal) {
            case Headphones: case Headset: result = RouteHeadphones; break;
            case Speakers: case DigitalAudioDisplayDevice: result = RouteSpeakers; break;
            default: result = RouteOther; break;
        }
    }
    PropVariantClear(&form);
    return result;
}

class RouteListener final : public IMMNotificationClient {
    Notify notify;
    long refs = 1;
public:
    explicit RouteListener(Notify callback) : notify(callback) {}
    ULONG STDMETHODCALLTYPE AddRef() override { return InterlockedIncrement(&refs); }
    ULONG STDMETHODCALLTYPE Release() override {
        ULONG left = InterlockedDecrement(&refs);
        if (!left) delete this;
        return left;
    }
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void **out) override {
        if (!out) return E_POINTER;
        if (iid == __uuidof(IUnknown) || iid == __uuidof(IMMNotificationClient)) {
            *out = static_cast<IMMNotificationClient*>(this); AddRef(); return S_OK;
        }
        *out = nullptr; return E_NOINTERFACE;
    }
    HRESULT STDMETHODCALLTYPE OnDefaultDeviceChanged(EDataFlow flow, ERole role, LPCWSTR id) override {
        if (flow == eRender && role == eConsole) notify(id, id ? std::wcslen(id) : 0, false, false);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE OnDeviceAdded(LPCWSTR) override { return S_OK; }
    HRESULT STDMETHODCALLTYPE OnDeviceRemoved(LPCWSTR id) override {
        if (!id) return S_OK;
        notify(id, std::wcslen(id), true, false);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE OnDeviceStateChanged(LPCWSTR id, DWORD state) override {
        if (!id) return S_OK;
        if (state & (DEVICE_STATE_UNPLUGGED | DEVICE_STATE_NOTPRESENT | DEVICE_STATE_DISABLED))
            notify(id, std::wcslen(id), true, false);
        return S_OK;
    }
    HRESULT STDMETHODCALLTYPE OnPropertyValueChanged(LPCWSTR, const PROPERTYKEY) override { return S_OK; }
};

struct Subscription {
    EndpointReader reader{COINIT_APARTMENTTHREADED};
    RouteListener *listener;
    HRESULT status;
    explicit Subscription(Notify callback) : listener(new RouteListener(callback)),
        status(reader.devices ? reader.devices->RegisterEndpointNotificationCallback(listener) : E_FAIL) {}
    ~Subscription() {
        if (SUCCEEDED(status)) reader.devices->UnregisterEndpointNotificationCallback(listener);
        listener->Release();
    }
};

extern "C" int listen_route_start(Notify callback) {
    static Subscription *subscription = new Subscription(callback);
    if (FAILED(subscription->status)) return subscription->status;
    IMMDevice *initial = nullptr;
    if (SUCCEEDED(subscription->reader.devices->GetDefaultAudioEndpoint(eRender, eConsole, &initial))) {
        wchar_t *id = nullptr;
        if (SUCCEEDED(initial->GetId(&id))) {
            callback(id, std::wcslen(id), false, true);
            CoTaskMemFree(id);
        }
        initial->Release();
    }
    return S_OK;
}
