package com.parsfilo.astrology.feature.monthly

import androidx.lifecycle.SavedStateHandle
import com.google.common.truth.Truth.assertThat
import com.parsfilo.astrology.MainDispatcherRule
import com.parsfilo.astrology.core.ads.AdEligibilityChecker
import com.parsfilo.astrology.core.data.preferences.UserPreferencesRepository
import com.parsfilo.astrology.core.data.repository.AnalyticsEvents
import com.parsfilo.astrology.core.data.repository.AnalyticsRepository
import com.parsfilo.astrology.core.data.repository.ContentRepository
import com.parsfilo.astrology.core.data.repository.RemoteConfigRepository
import com.parsfilo.astrology.core.domain.model.MonthlyHoroscope
import com.parsfilo.astrology.core.domain.model.RemoteFlags
import com.parsfilo.astrology.core.domain.model.UserPreferences
import com.parsfilo.astrology.core.util.AppException
import com.parsfilo.astrology.core.util.AppResult
import com.parsfilo.astrology.core.util.TimeUtils
import io.mockk.coEvery
import io.mockk.coJustRun
import io.mockk.coVerify
import io.mockk.mockk
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class MonthlyViewModelTest {
    @get:Rule
    val mainDispatcherRule = MainDispatcherRule()

    private val contentRepository = mockk<ContentRepository>()
    private val preferencesRepository = mockk<UserPreferencesRepository>()
    private val analyticsRepository = mockk<AnalyticsRepository>()
    private val remoteConfigRepository = mockk<RemoteConfigRepository>()
    private val adEligibilityChecker = mockk<AdEligibilityChecker>()

    private fun stubEnvironment(
        selectedSign: String = "aries",
        language: String = "tr",
        showBannerAds: Boolean = false,
        canShowBannerAds: Boolean = false,
    ) {
        coEvery { preferencesRepository.current() } returns
            UserPreferences(selectedSign = selectedSign, language = language)
        coEvery { remoteConfigRepository.fetchFlags() } returns RemoteFlags(showBannerAds = showBannerAds)
        coEvery { adEligibilityChecker.canShowBannerAds() } returns canShowBannerAds
        coJustRun { analyticsRepository.track(any(), any()) }
    }

    private fun stubMonthlyResult(result: AppResult<MonthlyHoroscope>) {
        coEvery { contentRepository.getMonthly(any(), any(), any(), any()) } returns result
    }

    private fun stubSequentialMonthlyResults(vararg results: AppResult<MonthlyHoroscope>) {
        var index = 0
        coEvery { contentRepository.getMonthly(any(), any(), any(), any()) } coAnswers {
            results[index++]
        }
    }

    private fun createViewModel(
        sign: String? = null,
    ): MonthlyViewModel {
        val savedStateHandle =
            if (sign == null) {
                SavedStateHandle()
            } else {
                SavedStateHandle(mapOf("sign" to sign))
            }
        return MonthlyViewModel(
            savedStateHandle = savedStateHandle,
            contentRepository = contentRepository,
            preferencesRepository = preferencesRepository,
            analyticsRepository = analyticsRepository,
            remoteConfigRepository = remoteConfigRepository,
            adEligibilityChecker = adEligibilityChecker,
        )
    }

    private fun TestScope.createViewModelAndSettle(
        sign: String? = null,
    ): MonthlyViewModel {
        val viewModel = createViewModel(sign)
        advanceUntilIdle()
        return viewModel
    }

    private fun TestScope.createViewModelAndRefresh(
        sign: String? = null,
    ): MonthlyViewModel {
        val viewModel = createViewModelAndSettle(sign = sign)
        viewModel.onEvent(MonthlyUiEvent.Refresh)
        advanceUntilIdle()
        return viewModel
    }

    private fun verifyGetMonthlyCall(
        sign: String,
        language: String,
        forceRefresh: Boolean,
    ) {
        coVerify(exactly = 1) {
            contentRepository.getMonthly(sign, language, TimeUtils.monthIdentifier(), forceRefresh)
        }
    }

    private fun verifyMonthlyViewed(
        sign: String,
        expectedTimes: Int = 1,
    ) {
        coVerify(exactly = expectedTimes) {
            analyticsRepository.track(
                AnalyticsEvents.MONTHLY_VIEWED,
                mapOf("sign" to sign),
            )
        }
    }

    @Test
    fun `uses sign argument and prefs language for monthly content and analytics`() =
        runTest {
            val monthly = monthly(sign = "leo", language = "en")
            stubEnvironment(language = "en", showBannerAds = true, canShowBannerAds = true)
            stubMonthlyResult(AppResult.Success(monthly))

            val viewModel = createViewModelAndSettle(sign = "leo")

            assertThat(viewModel.state.value.monthly).isEqualTo(monthly)
            assertThat(viewModel.state.value.showBannerAd).isTrue()
            assertThat(viewModel.state.value.isLoading).isFalse()
            assertThat(viewModel.state.value.error).isNull()
            verifyGetMonthlyCall(sign = "leo", language = "en", forceRefresh = false)
            verifyMonthlyViewed(sign = "leo")
        }

    @Test
    fun `falls back to selected preference sign when saved state has no sign`() =
        runTest {
            val monthly = monthly(sign = "pisces", language = "tr")
            stubEnvironment(selectedSign = "pisces", canShowBannerAds = true)
            stubMonthlyResult(AppResult.Success(monthly))

            val viewModel = createViewModelAndSettle()

            assertThat(viewModel.state.value.monthly).isEqualTo(monthly)
            assertThat(viewModel.state.value.showBannerAd).isFalse()
            verifyGetMonthlyCall(sign = "pisces", language = "tr", forceRefresh = false)
            verifyMonthlyViewed(sign = "pisces")
        }

    @Test
    fun `shows banner only when remote flag and eligibility both allow it`() =
        runTest {
            val cases =
                listOf(
                    Triple(true, true, true),
                    Triple(false, true, false),
                    Triple(true, false, false),
                    Triple(false, false, false),
                )

            for ((showBannerAds, canShowBannerAds, expected) in cases) {
                val monthly = monthly(sign = "aries", language = "tr")
                stubEnvironment(showBannerAds = showBannerAds, canShowBannerAds = canShowBannerAds)
                stubMonthlyResult(AppResult.Success(monthly))

                val viewModel = createViewModelAndSettle(sign = "aries")

                assertThat(viewModel.state.value.showBannerAd).isEqualTo(expected)
            }
        }

    @Test
    fun `initial load reports loading until content arrives`() =
        runTest {
            val release = CompletableDeferred<Unit>()
            val monthly = monthly(sign = "aries", language = "tr")
            stubEnvironment()
            coEvery { contentRepository.getMonthly(any(), any(), any(), any()) } coAnswers {
                release.await()
                AppResult.Success(monthly)
            }

            val viewModel = createViewModel(sign = "aries")
            runCurrent()

            assertThat(viewModel.state.value.isLoading).isTrue()
            assertThat(viewModel.state.value.isRefreshing).isFalse()
            assertThat(viewModel.state.value.monthly).isNull()

            release.complete(Unit)
            advanceUntilIdle()

            assertThat(viewModel.state.value.isLoading).isFalse()
            assertThat(viewModel.state.value.monthly).isEqualTo(monthly)
        }

    @Test
    fun `refresh keeps existing monthly visible while refreshing`() =
        runTest {
            val initial = monthly(sign = "aries", language = "tr")
            val refreshed = initial.copy(month = "2026-08", summary = "Yeni aylik ozet")
            val release = CompletableDeferred<Unit>()
            var calls = 0
            stubEnvironment()
            coEvery { contentRepository.getMonthly(any(), any(), any(), any()) } coAnswers {
                calls += 1
                if (calls == 1) {
                    AppResult.Success(initial)
                } else {
                    release.await()
                    AppResult.Success(refreshed)
                }
            }

            val viewModel = createViewModel(sign = "aries")
            advanceUntilIdle()
            viewModel.onEvent(MonthlyUiEvent.Refresh)
            runCurrent()

            assertThat(viewModel.state.value.isLoading).isFalse()
            assertThat(viewModel.state.value.isRefreshing).isTrue()
            assertThat(viewModel.state.value.monthly).isEqualTo(initial)

            release.complete(Unit)
            advanceUntilIdle()

            assertThat(viewModel.state.value.isLoading).isFalse()
            assertThat(viewModel.state.value.isRefreshing).isFalse()
            assertThat(viewModel.state.value.monthly).isEqualTo(refreshed)
            verifyGetMonthlyCall(sign = "aries", language = "tr", forceRefresh = true)
        }

    @Test
    fun `error surfaces message while preserving existing monthly data`() =
        runTest {
            val initial = monthly(sign = "aries", language = "tr")
            stubEnvironment()
            stubSequentialMonthlyResults(
                AppResult.Success(initial),
                AppResult.Error(AppException.NetworkException("Baglanti hatasi")),
            )

            val viewModel = createViewModelAndRefresh(sign = "aries")

            assertThat(viewModel.state.value.monthly).isEqualTo(initial)
            assertThat(viewModel.state.value.error).isEqualTo("Baglanti hatasi")
            assertThat(viewModel.state.value.isLoading).isFalse()
            assertThat(viewModel.state.value.isRefreshing).isFalse()
        }

    @Test
    fun `loading result leaves state unchanged`() =
        runTest {
            stubEnvironment()
            stubMonthlyResult(AppResult.Loading)

            val viewModel = createViewModelAndSettle(sign = "aries")

            assertThat(viewModel.state.value).isEqualTo(MonthlyUiState())
            verifyMonthlyViewed(sign = "aries")
        }

    @Test
    fun `loading result on refresh keeps existing monthly data`() =
        runTest {
            val initial = monthly(sign = "aries", language = "tr")
            stubEnvironment()
            stubSequentialMonthlyResults(
                AppResult.Success(initial),
                AppResult.Loading,
            )

            val viewModel = createViewModelAndRefresh(sign = "aries")

            assertThat(viewModel.state.value.monthly).isEqualTo(initial)
            assertThat(viewModel.state.value.error).isNull()
            assertThat(viewModel.state.value.isLoading).isFalse()
            assertThat(viewModel.state.value.isRefreshing).isTrue()
        }

    @Test
    fun `tracks monthly viewed on every load`() =
        runTest {
            val monthly = monthly(sign = "aries", language = "tr")
            stubEnvironment()
            stubMonthlyResult(AppResult.Success(monthly))

            val viewModel = createViewModelAndSettle(sign = "aries")
            viewModel.onEvent(MonthlyUiEvent.Refresh)
            advanceUntilIdle()

            verifyMonthlyViewed(sign = "aries", expectedTimes = 2)
        }

    private fun monthly(
        sign: String,
        language: String,
    ): MonthlyHoroscope =
        MonthlyHoroscope(
            month = "2026-07",
            monthStart = "2026-07-01",
            monthEnd = "2026-07-31",
            sign = sign,
            language = language,
            summary = "Aylik ozet",
            love = "Ask",
            career = "Kariyer",
            money = "Para",
            bestDay = "Cuma",
            warning = "Dikkat",
        )
}
